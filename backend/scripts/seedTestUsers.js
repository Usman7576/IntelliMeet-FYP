/**
 * ============================================================
 * Seed three test accounts for local development
 * ============================================================
 *   node scripts/seedTestUsers.js
 *
 * Safety:
 *  - Refuses to run when NODE_ENV=production, so test accounts with a
 *    known password can never be created in the live database.
 *  - The password comes from SEED_PASSWORD; if unset, a random one is
 *    generated and printed once. There is no hard-coded password.
 *  - Reads backend/.env no matter which folder it is run from.
 * ============================================================
 */

const crypto = require('crypto');
const config = require('../config/environment');
const mongoose = require('mongoose');
const User = require('../models/User');

const ACCOUNTS = [
  { fullName: 'Test User A', email: 'testa@intellimeet.local' },
  { fullName: 'Test User B', email: 'testb@intellimeet.local' },
  { fullName: 'Test User C', email: 'testc@intellimeet.local' },
];

async function seedUsers() {
  if (config.NODE_ENV === 'production') {
    console.error('Refusing to seed test users with NODE_ENV=production.');
    process.exit(1);
  }

  const password = process.env.SEED_PASSWORD || `Test-${crypto.randomBytes(9).toString('base64url')}1!`;
  if (password.length < 8) {
    console.error('SEED_PASSWORD must be at least 8 characters.');
    process.exit(1);
  }

  try {
    await mongoose.connect(config.MONGODB_URI);
    console.log('Connected to DB');

    for (const account of ACCOUNTS) {
      const existing = await User.findOne({ email: account.email });
      if (existing) {
        console.log(`User already exists: ${account.email}`);
        continue;
      }
      await User.create({ ...account, password });
      console.log(`Created user: ${account.email}`);
    }

    if (!process.env.SEED_PASSWORD) {
      console.log(`\nPassword for newly created test users: ${password}\n(Set SEED_PASSWORD to choose it.)`);
    }
    console.log('Done.');
    await mongoose.disconnect();
    process.exit(0);
  } catch (error) {
    console.error('Error seeding users:', error);
    process.exit(1);
  }
}

seedUsers();
