<!-- Written by AI on 2026.12.25 by model claude opus 5.6. -->

# AGENTS.md

This repository is public (`github.com/joshp123/ah-catalogue`). Never commit personal data, receipts, credentials, tokens, private paths, private hostnames, or raw transcripts.

It holds the AH Price Tracker (`ah.jjpcodes.com`): `ah/` is the collector and exporter (`ahcat`, Go, Protobuf and SQLite), `sites/ah/` is the page. Albert Wine and Beerculator are in [`joshp123/albertwine`](https://github.com/joshp123/albertwine).

Before changing UI, copy or product behaviour, read Josh's own words with `t3_thread_read` rather than a summary:

- Albert Wine: `thread:mcp:55234e19-6550-4c23-9f75-c4485c2ee56d:bc9c0c73-c1e9-4b1b-834d-93509f54e9c1:0`
- Beerculator: `1b35d244-ba9a-4357-a6cc-85b96b58c507`
- AH Price Tracker: `thread:mcp:dc501571-e38d-4c52-8d40-649320c28685:cdd66a20-fe6b-47ba-bce0-9fd7d474f615:0`
- Design feedback patterns: `826674b9-bd80-4f6f-b64e-0d6f6a418f73`

## What is live

The host that serves the site runs from its own checkout of this repository, so nothing is published by a push:

- `sites/ah/` is served straight from the checkout. Pulling there changes the page at once.
- `ah/bin/ahcat` is git-ignored. The program changes only when someone builds it there and restarts the server.

`nixos-config` has the server and the nightly export job.
