// Read only characters.definition during generation. Large embedded assets are needed for editing and exchange.
export const assetSchema = `
  CREATE TABLE IF NOT EXISTS character_assets (
    character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
    assets TEXT NOT NULL CHECK(json_valid(assets) AND json_type(assets)='array')
  ) STRICT;
`
