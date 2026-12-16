-- Run this only AFTER registering your normal account on the deployed website.
-- Replace the username below with your exact registered username.
-- This preserves the existing password hash and account ID.
UPDATE users
SET role = 'admin'
WHERE username = 'REPLACE_WITH_YOUR_USERNAME'
  AND role = 'player';

-- Verify the result:
SELECT id, username, role, is_active
FROM users
WHERE username = 'REPLACE_WITH_YOUR_USERNAME';
