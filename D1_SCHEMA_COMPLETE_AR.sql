-- ============================================================================
-- Crash Lab التعليمية - تهيئة قاعدة Cloudflare D1
-- الإصدار: 1
--
-- قاعدة البيانات تخزن نقاطًا افتراضية فقط. لا توجد أموال حقيقية أو مدفوعات.
-- الملف قابل لإعادة التشغيل: لا يحذف البيانات الموجودة ولا يكرر الإعدادات الثابتة.
-- المفاتيح الخارجية مفعلة تلقائيًا في Cloudflare D1؛ لا تغيّر PRAGMA الخاص بها.
--
-- للتطبيق المباشر:
--   npx wrangler d1 execute crash-lab-db --remote --file D1_SCHEMA_COMPLETE_AR.sql
--
-- للتسجيل ضمن سجل migrations في المشروع، استخدم بدلًا من ذلك:
--   npm run cf:db:migrate:remote
--   (بعد وضع database_id الحقيقي في wrangler.jsonc)
-- ملاحظة: أمر execute ينفذ SQL لكنه لا يسجل الملف كتطبيق migration.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) حسابات اللاعبين والإدارة
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  display_id TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
  credits_milli INTEGER NOT NULL DEFAULT 0 CHECK (credits_milli >= 0),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- 2) جولات اللعبة والرهانات
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('BETTING', 'FLYING', 'CRASHED')),
  crash_point REAL NOT NULL,
  started_at INTEGER NOT NULL,
  betting_ends_at INTEGER NOT NULL,
  crashed_at INTEGER,
  total_bets_milli INTEGER NOT NULL DEFAULT 0,
  total_payouts_milli INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS one_live_round
  ON rounds ((1)) WHERE status IN ('BETTING', 'FLYING');
CREATE INDEX IF NOT EXISTS idx_rounds_history ON rounds(status, id DESC);

CREATE TABLE IF NOT EXISTS bets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  round_id INTEGER NOT NULL REFERENCES rounds(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  stake_milli INTEGER NOT NULL CHECK (stake_milli > 0),
  auto_cashout REAL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CASHED_OUT', 'LOST')),
  cashout_multiplier REAL,
  payout_milli INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(round_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_bets_round ON bets(round_id);
CREATE INDEX IF NOT EXISTS idx_bets_active ON bets(status, round_id);
CREATE INDEX IF NOT EXISTS idx_bets_user ON bets(user_id, id DESC);

-- ---------------------------------------------------------------------------
-- 3) سجل الأرصدة وسجل إجراءات الإدارة
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS credit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_milli INTEGER NOT NULL,
  reason TEXT NOT NULL,
  reference_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON credit_ledger(user_id, id DESC);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL REFERENCES users(id),
  target_user_id INTEGER REFERENCES users(id),
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS admin_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL REFERENCES users(id),
  target_user_id INTEGER NOT NULL REFERENCES users(id),
  amount_milli INTEGER NOT NULL CHECK (amount_milli != 0),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------------------------------------------------------------------------
-- 4) الجلسات وإعدادات اللعبة وحدود الطلبات
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  sid_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS game_settings (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

-- الخزنة الافتراضية تبدأ بمليون CR، ويُمنح الحساب التعليمي الجديد 5,000 CR.
-- القيم مخزنة بوحدة الألف من الرصيد (milli-credits).
INSERT INTO game_settings(key, value) VALUES
  ('reserve_milli', 1000000000),
  ('total_issued_milli', 1000000000),
  ('paused', 0),
  ('pause_requested', 0)
ON CONFLICT(key) DO NOTHING;

CREATE TABLE IF NOT EXISTS api_rate_limits (
  bucket_hash TEXT NOT NULL,
  window_started_at INTEGER NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_hash, window_started_at)
);

-- ---------------------------------------------------------------------------
-- 5) مشغلات توزيع الرصيد الافتراضي وتسوية الرهان والسحب
-- ---------------------------------------------------------------------------

-- إنشاء لاعب جديد: نقل رصيد الترحيب من الخزنة الافتراضية دون سكّ نقاط جديدة.
CREATE TRIGGER IF NOT EXISTS grant_welcome_credits
AFTER INSERT ON users
WHEN NEW.role = 'player'
BEGIN
  SELECT CASE WHEN
    (SELECT value FROM game_settings WHERE key = 'reserve_milli') - 5000000 <
    COALESCE((SELECT SUM(stake_milli * 25) FROM bets WHERE status = 'ACTIVE'), 0)
  THEN RAISE(ABORT, 'The virtual reserve cannot fund a new demo account right now') END;
  UPDATE game_settings SET value = value - 5000000 WHERE key = 'reserve_milli';
  UPDATE users SET credits_milli = 5000000 WHERE id = NEW.id;
  INSERT INTO credit_ledger(user_id, amount_milli, reason)
    VALUES (NEW.id, 5000000, 'WELCOME_DEMO_CREDITS');
END;

-- إضافة رهان: خصم رصيد اللاعب وإيداع الحصة في الخزنة وتسجيل الحركة.
CREATE TRIGGER IF NOT EXISTS settle_new_bet
AFTER INSERT ON bets
BEGIN
  SELECT CASE WHEN
    (SELECT value FROM game_settings WHERE key = 'reserve_milli') + NEW.stake_milli <
    COALESCE((SELECT SUM(stake_milli * 25) FROM bets WHERE status = 'ACTIVE'), 0)
  THEN RAISE(ABORT, 'The virtual reserve cannot cover all maximum demo payouts right now') END;
  UPDATE users SET credits_milli = credits_milli - NEW.stake_milli
    WHERE id = NEW.user_id AND is_active = 1 AND credits_milli >= NEW.stake_milli;
  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'Not enough demo credits or account unavailable') END;
  UPDATE game_settings SET value = value + NEW.stake_milli WHERE key = 'reserve_milli';
  UPDATE rounds SET total_bets_milli = total_bets_milli + NEW.stake_milli WHERE id = NEW.round_id;
  INSERT INTO credit_ledger(user_id, amount_milli, reason, reference_id)
    VALUES (NEW.user_id, -NEW.stake_milli, 'ROUND_BET', NEW.id);
END;

-- سحب ناجح: خصم العائد من الخزنة وتحديث رصيد اللاعب وإجماليات الجولة والسجل.
CREATE TRIGGER IF NOT EXISTS settle_cashout
AFTER UPDATE OF status ON bets
WHEN OLD.status = 'ACTIVE' AND NEW.status = 'CASHED_OUT'
BEGIN
  UPDATE game_settings SET value = value - NEW.payout_milli
    WHERE key = 'reserve_milli' AND value >= NEW.payout_milli;
  SELECT CASE WHEN changes() != 1
    THEN RAISE(ABORT, 'Virtual reserve integrity check failed') END;
  UPDATE users SET credits_milli = credits_milli + NEW.payout_milli WHERE id = NEW.user_id;
  UPDATE rounds SET total_payouts_milli = total_payouts_milli + NEW.payout_milli WHERE id = NEW.round_id;
  INSERT INTO credit_ledger(user_id, amount_milli, reason, reference_id)
    VALUES (NEW.user_id, NEW.payout_milli, 'ROUND_PAYOUT', NEW.id);
END;

-- تعديل إداري: تحقق من الصلاحية والرصيد ثم تسجيل الأثر المحاسبي والتدقيقي.
CREATE TRIGGER IF NOT EXISTS apply_admin_adjustment
AFTER INSERT ON admin_adjustments
BEGIN
  SELECT CASE WHEN (SELECT role FROM users WHERE id = NEW.admin_id) != 'admin'
    THEN RAISE(ABORT, 'Admin access required') END;
  SELECT CASE WHEN (SELECT role FROM users WHERE id = NEW.target_user_id) != 'player'
    THEN RAISE(ABORT, 'Player not found') END;
  SELECT CASE WHEN (SELECT credits_milli FROM users WHERE id = NEW.target_user_id) + NEW.amount_milli < 0
    THEN RAISE(ABORT, 'Adjustment would make balance negative') END;
  SELECT CASE WHEN NEW.amount_milli > 0 AND
    (SELECT value FROM game_settings WHERE key = 'reserve_milli') - NEW.amount_milli <
    COALESCE((SELECT SUM(stake_milli * 25) FROM bets WHERE status = 'ACTIVE'), 0)
    THEN RAISE(ABORT, 'The uncommitted virtual reserve does not have enough demo credits') END;
  UPDATE users SET credits_milli = credits_milli + NEW.amount_milli WHERE id = NEW.target_user_id;
  UPDATE game_settings SET value = value - NEW.amount_milli WHERE key = 'reserve_milli';
  INSERT INTO credit_ledger(user_id, amount_milli, reason)
    VALUES (NEW.target_user_id, NEW.amount_milli, 'ADMIN: ' || NEW.reason);
  INSERT INTO admin_audit(admin_id, target_user_id, action, details)
    VALUES (NEW.admin_id, NEW.target_user_id, 'CREDIT_ADJUSTMENT', (NEW.amount_milli / 1000.0) || ': ' || NEW.reason);
END;

-- ---------------------------------------------------------------------------
-- نهاية التهيئة
-- ---------------------------------------------------------------------------
