// @ts-check
/**
 * Disk housekeeping for the run home: a wrapper around shared/cleanup.ts (suite-skills), one implementation for every
 * skill. Its header has the rule and every flag:
 *
 *   node cleanup.mjs [--du]                       list clones (recorded real cost), hidden checkouts, runs, locks
 *   node cleanup.mjs --auto [--yes]               the rule: runs and KEEP runs' data stay, clones go unless used
 *                                                 within a day, named by a run active within a day, or their branch
 *                                                 is alive; without --yes it lists what it would remove and why
 *   node cleanup.mjs --session [--yes]            what this agent session added, and what of it goes and why
 *   node cleanup.mjs --keep=<run>                 protect a run's apps, profiles and clones (runs/<run>/KEEP)
 *   node cleanup.mjs --clone=<name> [--run=<id>] [--force]
 *   node cleanup.mjs --clones --older-than=3 [--run=<id>] [--force]
 *   node cleanup.mjs --apps                       remove desktop user-data dirs nobody uses
 *   node cleanup.mjs --refs [--repo=<checkout>]   drop the refs/perf-ab/* revs.mjs fetched into the checkout
 */
import { main } from '../../../shared/cleanup.ts';

process.exitCode = await main(process.argv.slice(2));
