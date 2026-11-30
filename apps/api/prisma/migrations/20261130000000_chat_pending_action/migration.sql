-- Chat agent: a proposed write action (ticket / device request) awaiting user confirmation
ALTER TABLE "ChatSession" ADD COLUMN "pendingAction" JSONB;
