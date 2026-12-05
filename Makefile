# Stream Saver – development tasks.  Run `make` to list them, `make setup` once on a fresh machine.
SHELL := /bin/bash
.DEFAULT_GOAL := help
.PHONY: help setup doctor system-deps install-ffmpeg chrome fixtures check test test-unit test-e2e test-net \
        dev serve icons pack clean distclean

UNAME    := $(shell uname -s)
FIXTURES := test/fixtures/media
VERSION   = $(shell node -p 'require("./manifest.json").version')

help: ## Show this help
	@printf '\n  \033[1mStream Saver\033[0m – make <target>\n\n'
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z_-]+:.*## /{printf "  \033[32m%-12s\033[0m %s\n", $$1, $$2}' $(MAKEFILE_LIST)
	@printf '\n  Fresh clone? Run \033[1mmake setup\033[0m, then \033[1mmake test\033[0m or \033[1mmake dev\033[0m.\n\n'

# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------

setup: system-deps node_modules/.stamp chrome fixtures ## Install everything needed to develop and test
	@printf '\n\033[32m✔ dev environment ready.\033[0m  make test | make dev | make pack\n'

system-deps: ## Check Node, install ffmpeg/ffprobe if they are missing
	@node -e 'const [a,b]=process.versions.node.split(".").map(Number); if (a<20 || (a===20 && b<11)) { console.error("Node >= 20.11 is required, found " + process.version); process.exit(1) }'
	@if command -v ffmpeg >/dev/null && command -v ffprobe >/dev/null; then echo "✔ ffmpeg $$(ffmpeg -version | head -1 | cut -d' ' -f3)"; else $(MAKE) --no-print-directory install-ffmpeg; fi

install-ffmpeg:
ifeq ($(UNAME),Darwin)
	@command -v brew >/dev/null || { echo "Homebrew is needed to install ffmpeg: https://brew.sh"; exit 1; }
	brew install ffmpeg
else
	@if command -v apt-get >/dev/null; then sudo apt-get update && sudo apt-get install -y ffmpeg; \
	elif command -v pacman >/dev/null; then sudo pacman -S --noconfirm ffmpeg; \
	else echo "Install ffmpeg (with libx264) and ffprobe using your package manager, then re-run make setup."; exit 1; fi
endif

node_modules/.stamp: package.json $(wildcard package-lock.json)
	npm install --no-audit --no-fund
	@touch $@

chrome: node_modules/.stamp ## Download Chrome for Testing (used by the browser tests and `make dev`)
	@node scripts/chrome-path.cjs --quiet >/dev/null 2>&1 && echo "✔ Chrome for Testing: $$(node scripts/chrome-path.cjs)" || PLAYWRIGHT_SKIP_BROWSER_GC=1 npx --no-install playwright-core install chromium

fixtures: $(FIXTURES)/.stamp ## Generate the test media with ffmpeg (HLS, AES, fMP4, DASH, DRM/live/broken playlists)
$(FIXTURES)/.stamp: scripts/make-fixtures.sh
	bash scripts/make-fixtures.sh $(FIXTURES)

doctor: ## Show tool versions and what is (not) installed
	@printf 'node        %s\n' "$$(node -v)"
	@printf 'npm         %s\n' "$$(npm -v)"
	@printf 'ffmpeg      %s\n' "$$(command -v ffmpeg >/dev/null && ffmpeg -version | head -1 | cut -d' ' -f3 || echo MISSING – make system-deps)"
	@printf 'ffprobe     %s\n' "$$(command -v ffprobe || echo MISSING – make system-deps)"
	@printf 'playwright  %s\n' "$$([ -d node_modules/playwright-core ] && node -p 'require("playwright-core/package.json").version' || echo MISSING – make setup)"
	@printf 'chrome      %s\n' "$$(node scripts/chrome-path.cjs 2>&1 || true)"
	@printf 'fixtures    %s\n' "$$([ -f $(FIXTURES)/.stamp ] && echo ready || echo MISSING – make fixtures)"
	@printf 'extension   %s\n' "$$(node -p 'require("./manifest.json").name + " " + require("./manifest.json").version')"

# ---------------------------------------------------------------------------
# Test
# ---------------------------------------------------------------------------

check: ## Validate the manifest and syntax-check every JS file
	@node scripts/check.cjs

test: check test-unit test-e2e ## Everything that runs offline: checks, unit tests, browser tests

test-unit: node_modules/.stamp $(FIXTURES)/.stamp ## Parsers, classification, the fMP4 merger and the MediaSource recorder (no browser)
	@for f in test/unit/*.test.mjs; do printf '\n\033[32m▶ %s\033[0m\n' "$$f"; node "$$f" || exit 1; done

test-e2e: chrome $(FIXTURES)/.stamp ## Real Chrome + the extension + a local server (downloads, edge cases, DASH, capture, popup look)
	@node test/e2e/run.cjs

test-net: chrome $(FIXTURES)/.stamp ## Download real public HLS/DASH streams from the internet (needs network)
	@node test/e2e/run.cjs --net

# ---------------------------------------------------------------------------
# Develop
# ---------------------------------------------------------------------------

dev: chrome $(FIXTURES)/.stamp ## Open Chrome for Testing with the extension loaded and the local test page
	@node scripts/dev.cjs

serve: $(FIXTURES)/.stamp ## Only the local test server on http://localhost:8099
	@node test/e2e/server.cjs

icons: chrome ## Re-render icons/*.png
	@node scripts/make-icons.cjs

pack: check ## Zip the extension into dist/ (for sharing or the Chrome Web Store)
	@mkdir -p dist && rm -f dist/stream-saver-$(VERSION).zip
	@zip -qr dist/stream-saver-$(VERSION).zip manifest.json background.js content.js capture-hook.js capture-relay.js offscreen.html offscreen.js popup.html popup.css popup.js icons lib -x '*.DS_Store'
	@echo "✔ dist/stream-saver-$(VERSION).zip ($$(du -h dist/stream-saver-$(VERSION).zip | cut -f1))"

clean: ## Remove build output, test output and the dev profile
	rm -rf dist test/.out .dev-profile

distclean: clean ## …and node_modules and the generated fixtures
	rm -rf node_modules test/fixtures/media
