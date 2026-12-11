#!/bin/sh
docker compose up --build -d db
docker compose exec -it db psql -c "UPDATE chain_sync_state SET last_processed_block = $1 WHERE id = true;"
