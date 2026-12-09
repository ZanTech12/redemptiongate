'use strict';

// ============================================================
// Generate a bcrypt hash for the Admin Bills page password.
//
// Usage:
//   node scripts/generate-bills-password-hash.js "YourPasswordHere"
//
// Then paste the printed line into your backend .env file:
//   BILLS_PAGE_PASSWORD_HASH=$2a$10$...
// ============================================================

const bcrypt = require('bcryptjs');

const password = process.argv[2];

if (!password || String(password).trim().length < 6) {
    console.error(
        'Usage: node scripts/generate-bills-password-hash.js "YourPasswordHere"'
    );
    console.error('The password must be at least 6 characters long.');

    process.exit(1);
}

const hash = bcrypt.hashSync(String(password).trim(), 10);

console.log('\nPaste this line into your backend .env file:\n');
console.log(`BILLS_PAGE_PASSWORD_HASH=${hash}`);
console.log(
    '\nAnyone with this hash cannot recover the password — but keep .env private anyway.\n'
);
