CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id);
CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads (created_at);
