DO $migration$
    DECLARE migrationId INT;
    DECLARE lastSuccessfulMigrationId INT;
BEGIN
    -- The migration ID of this file
    migrationId := 53;

    -- Get the migration ID of the last file to be successfully run
    SELECT MAX(id) INTO lastSuccessfulMigrationId
    FROM migrations;

    -- Only execute this script if its migration ID is next after the last successful migration ID
    IF migrationId - lastSuccessfulMigrationId = 1 THEN
        -- Whether this client's alerts also go to the Brave Signal app
        ALTER TABLE clients ADD COLUMN IF NOT EXISTS signal_enabled BOOLEAN NOT NULL DEFAULT false;

        -- Events waiting to be sent to Brave Signal. Saved with the session change, so a restart can't lose an alert.
        CREATE TABLE IF NOT EXISTS signal_outbox (
            id                  BIGINT          GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            event_id            UUID            NOT NULL DEFAULT gen_random_uuid(),
            session_id          UUID            NOT NULL,
            payload             JSONB           NOT NULL,
            attempts            INT             NOT NULL DEFAULT 0,
            created_at          TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
            next_attempt_at     TIMESTAMPTZ     NOT NULL DEFAULT NOW()
        );

        -- Update the migration ID of the last file to be successfully run to the migration ID of this file
        INSERT INTO migrations (id)
        VALUES (migrationId);
    END IF;
END $migration$;
