import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// DATABASE_URL is only required for commands that talk to the database
// (migrate, studio). `prisma generate` works without it, which keeps
// Docker image builds free of database credentials.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
