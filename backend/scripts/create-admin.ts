/**
 * Creates an administrator account, or promotes an existing account.
 *
 *   node dist/scripts/create-admin.js <username> <email>
 *   node dist/scripts/create-admin.js --promote <username>
 *
 * The password is read from ADMIN_PASSWORD; when unset a strong random
 * password is generated and printed once.
 */
import 'reflect-metadata';
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import * as argon2 from 'argon2';
import { emailSchema, passwordSchema, usernameSchema } from '../src/auth/auth.schemas';
import { loadConfig } from '../src/config/app-config';
import { PrismaClient } from '../src/generated/prisma/client';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config = loadConfig();
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: config.databaseUrl }) });
  try {
    if (args[0] === '--promote') {
      const username = usernameSchema.parse(args[1] ?? '');
      const user = await prisma.user.update({ where: { username }, data: { role: 'ADMIN', status: 'ACTIVE' } });
      console.log(`Promoted "${user.username}" to administrator.`);
      return;
    }
    const [rawUsername, rawEmail] = args;
    if (!rawUsername || !rawEmail) {
      console.error('Usage: create-admin <username> <email>  |  create-admin --promote <username>');
      process.exitCode = 2;
      return;
    }
    const username = usernameSchema.parse(rawUsername);
    const email = emailSchema.parse(rawEmail);
    const generated = !process.env.ADMIN_PASSWORD;
    const password = process.env.ADMIN_PASSWORD ?? randomBytes(18).toString('base64url');
    passwordSchema.parse(password);

    const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    await prisma.user.create({ data: { username, email, passwordHash, role: 'ADMIN' } });
    console.log(`Created administrator "${username}".`);
    if (generated) console.log(`Generated password (shown once): ${password}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: Error) => {
  console.error(`Failed: ${err.message}`);
  process.exit(1);
});
