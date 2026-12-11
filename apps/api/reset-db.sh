#!/bin/sh
# Wipe the DB to a clean empty schema. The schema itself is (re)built by the
# `migrate` one-shot service on the next `docker compose up` (issue #6: GORM
# AutoMigrate is the structural source of truth — schema.sql is gone). Dropping
# the public schema is still needed because AutoMigrate only adds, never cleans
# out stale rows/columns from a previous run.
set -e
docker compose up --build -d db
# wait for postgres to accept connections before issuing DDL
until docker compose exec -T db pg_isready -U root >/dev/null 2>&1; do sleep 0.5; done
docker compose exec -T db psql -c "DROP SCHEMA public CASCADE;"
docker compose exec -T db psql -c "CREATE SCHEMA public;"
