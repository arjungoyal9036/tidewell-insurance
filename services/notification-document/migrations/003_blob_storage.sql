-- Document bytes can live in Azure Blob Storage (AC-DOC-02). Metadata, ownership and the checksum stay here.
ALTER TABLE documents ADD COLUMN storage text NOT NULL DEFAULT 'db' CHECK (storage IN ('db', 'azure-blob'));
ALTER TABLE documents ADD COLUMN blob_name text;
ALTER TABLE documents ALTER COLUMN content DROP NOT NULL;
ALTER TABLE documents ADD CONSTRAINT documents_storage_location CHECK (
  (storage = 'db' AND content IS NOT NULL AND blob_name IS NULL) OR
  (storage = 'azure-blob' AND content IS NULL AND blob_name IS NOT NULL)
);
