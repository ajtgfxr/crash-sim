const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const db = require('../src/db');

(async () => {
  const username = process.argv[2];
  const password = process.argv[3];
  if (!username || !/^[A-Za-z0-9_]{3,20}$/.test(username) || !password || password.length < 12 || password.length > 72) {
    console.error('Usage: npm run create-admin -- <username> <password-12-to-72-chars>');
    process.exitCode = 1;
    db.close();
    return;
  }
  const hash = await bcrypt.hash(password, 12);
  try {
    const create = db.transaction(() => {
      let displayId;
      do {
        displayId = `${crypto.randomInt(100, 1000)}••••${crypto.randomInt(100, 1000)}`;
      } while (db.prepare('SELECT 1 FROM users WHERE display_id=?').get(displayId));
      db.prepare("INSERT INTO users(username,display_id,password_hash,role,credits_milli) VALUES(?,?,?,'admin',0)")
        .run(username, displayId, hash);
    });
    create();
    console.log(`Admin "${username}" created. Store the password securely.`);
  } catch (e) {
    console.error('Could not create admin:', e.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
})();
