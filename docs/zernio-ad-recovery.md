# Instagram ad comments

A boosted reel has an original post ID and may have multiple ad media IDs.
Match a post campaign using either media ID. Address both the public and
private replies to the actual commented media and comment ID. Never substitute
the advertising campaign ID for the media ID.

## Operational checks

Filter Railway worker logs for `comment_processing` and the Instagram comment ID.
A completed queue job alone says nothing about delivery. Check for `matched`,
`public_reply_sent` and `dm_sent` independently. These indicate successful API
responses and persisted state. They do not prove that the recipient saw the DM.
Check the DM log for error detail. An unconfirmed send may have succeeded.
Do not reset delivery claims or replay an unconfirmed send.

Other outcomes include `no_post_match`, `campaign_inactive`,
`outside_campaign_window`, `keyword_mismatch`, `duplicate`,
`private_reply_used`, `retry_scheduled`, `rate_limit` and `plan_limit`.
If the diagnostic query fails, `no_active_post_match` combines inactive and
absent campaigns. An `ad_lookup_failed` warning means the original post can
still be polled but ad discovery was unavailable for this account.

Each sweep looks up mappings once per connected account within its workspace.
It uses the preceding 90 days of stored events. A Zernio ad becomes discoverable
when a signed comment webhook first provides the mapping. The sweep skips
older comments on that copy, except the exact discovery event, which can
need recovery after a queue failure. The default 72-hour lookback, campaign
window, owner replies, attempt limits and delivery claims still apply.
Ads without any mapping cannot be discovered by this process.

## Review missed comments without sending

Use original Zernio event bodies collected under authorized access. Keep the
JSON file outside the repository. Supply a JSON array with up to 5,000
objects, each containing the event body rather than its HTTP headers.
Use a read-only database connection or restored snapshot and the internal
Instagram connection ID for the workspace.

```sh
npx --no-install tsx scripts/review-ad-comments.ts WORKSPACE_ID CONNECTION_ID PATH_TO_JSON
```

This command uses a read-only PostgreSQL transaction. It has no send mode.
It checks account identity, deduplicates comment IDs, excludes existing DM
log entries including uncertain attempts, and flags only recent events with
a single matching original campaign for manual review. Its conservative
72-hour review horizon is independent of provider eligibility. Output contains
IDs and statuses. Treat it as private. It does not import historical mappings.

Before considering a separate recovery operation, check current campaign
settings, existing public replies, provider send history, timing and eligibility.
Get explicit approval for the specific recipients and actions. Never use mass
webhook redelivery as a recovery mechanism.

## Release and rollback

No migration or new environment variable is required. Before rollout, take a
fresh database backup and verify it restores. After approval, update the worker
before the webhook service so that the scoped recovery rules are already active.
Use a new comment on a controlled ad and another on the original post for the
live check. Confirm both API actions and actual receipt. Do not reuse customer
comments. For rollback, stop new ad ingestion first. Retain the scoped recovery
worker while assessing in-flight jobs and saved mappings. An older worker can
still discover persisted ad mappings and lacks the cutoff. Rolling back code
cannot retract messages already sent.
