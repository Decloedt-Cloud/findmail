-- AlterEnum
-- A match run keeps three times what one batch can show, but the surplus used to
-- be thrown away with the run. It is now stored in the catalog unread, and this
-- job writes the audience profile that makes it reachable by catalog reuse.
ALTER TYPE "JobType" ADD VALUE 'WRITE_CHANNEL_ICPS';
