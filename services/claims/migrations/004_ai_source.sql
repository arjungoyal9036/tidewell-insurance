-- AI reviews can now come from an Azure OpenAI deployment (e.g. gpt-oss-20b) as well as Claude or the rule engine.
ALTER TABLE claim_ai_reviews DROP CONSTRAINT IF EXISTS claim_ai_reviews_source_check;
ALTER TABLE claim_ai_reviews ADD CONSTRAINT claim_ai_reviews_source_check CHECK (source IN ('claude', 'azure-openai', 'rules'));
