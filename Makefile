.PHONY: up down logs migrate seed admin test test-py lint typecheck check loadtest

up:            ## Start the whole stack in Docker
	docker compose up --build -d
down:          ## Stop it (add -v to wipe data)
	docker compose down
logs:
	docker compose logs -f --tail=100
migrate:       ## Apply SQL migrations
	npm run db:migrate
seed:          ## 30 days of demo data for 200 users (login printed at the end)
	npm run db:seed
seed-docker:
	docker compose run --rm worker npm run db:seed
admin:         ## Create an admin console user:  make admin EMAIL=you@example.com
	npm run admin:create -- $(EMAIL)
test:          ## Unit + integration tests (needs Postgres; Redis is started automatically)
	npm test
test-py:
	npm run test:py
lint:
	npm run lint
typecheck:
	npm run typecheck
check: lint typecheck test test-py
loadtest:      ## k6 load test against a running collector:  make loadtest KEY=mk_live_...
	k6 run -e MARGINLY_KEY=$(KEY) loadtest/ingest.js
