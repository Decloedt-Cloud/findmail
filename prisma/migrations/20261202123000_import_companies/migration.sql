-- Company CSV imports run as their own job so an 800k-row file
-- does not go through the channel import path.
ALTER TYPE "JobType" ADD VALUE IF NOT EXISTS 'IMPORT_COMPANIES';
