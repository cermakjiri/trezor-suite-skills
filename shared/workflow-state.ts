/**
 * Zod schema and inferred types for `work.json`'s `workflow` field, split out so both `shared/suite-env.ts` (which
 * owns `WorkSchema`) and `shared/workflow.ts` share it without a circular runtime dependency.
 */
import { z } from 'zod';

import { ModelSchema, TargetSchema } from './parse.ts';

export const StepIdSchema = z.enum([
    'env',
    'context',
    'scenarios',
    'confirm',
    'tests',
    'gate',
    'verify',
    'check',
    'push',
    'comment',
    'ci',
]);
export type StepId = z.infer<typeof StepIdSchema>;

export const StepCheckpointSchema = z.object({
    at: z.string(),
    fingerprint: z.string(),
});
export type StepCheckpoint = z.infer<typeof StepCheckpointSchema>;

export const WorkflowRunningSchema = z.object({
    step: StepIdSchema,
    pid: z.int(),
    at: z.string(),
});

export const WorkflowStateSchema = z.object({
    v: z.literal(1),
    pr: z.int(),
    from: z.string(),
    suite: z.exactOptional(z.string()),
    targets: z.array(TargetSchema),
    models: z.array(ModelSchema),
    repeat: z.int(),
    /** the user asked for these GitHub writes */
    push: z.boolean(),
    comment: z.boolean(),
    agent: z.exactOptional(z.string()),
    tests: z.array(z.string()),
    steps: z.partialRecord(StepIdSchema, StepCheckpointSchema),
    running: z.exactOptional(WorkflowRunningSchema),
});
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;

// ------------------------------------------------------------------ perf-task-workflow (`work.json`'s `perf`)
export const IssueVerdictSchema = z.enum(['pending', 'relevant', 'already-fixed', 'changed']);
export type IssueVerdict = z.infer<typeof IssueVerdictSchema>;

export const EvidenceStatusSchema = z.enum(['ok', 'stale', 'skipped']);
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;

export const ProfileStateSchema = z.object({
    tool: z.exactOptional(z.string()),
    run: z.exactOptional(z.string()),
    revA: z.exactOptional(z.string()),
    revB: z.exactOptional(z.string()),
    status: EvidenceStatusSchema,
    staleReason: z.exactOptional(z.string()),
});
export type ProfileState = z.infer<typeof ProfileStateSchema>;

export const RecordStateSchema = z.object({
    pair: z.exactOptional(z.string()),
    flows: z.array(z.string()),
    revA: z.exactOptional(z.string()),
    revB: z.exactOptional(z.string()),
    verdict: z.exactOptional(z.string()),
    status: EvidenceStatusSchema,
    staleReason: z.exactOptional(z.string()),
});
export type RecordState = z.infer<typeof RecordStateSchema>;

export const IssueStateSchema = z.object({
    number: z.int().min(1),
    verdict: IssueVerdictSchema,
    fixedBy: z.exactOptional(z.string()),
    commit: z.exactOptional(z.string()),
    subject: z.exactOptional(z.string()),
    behaviourDiff: z.exactOptional(z.string()),
    profile: z.exactOptional(ProfileStateSchema),
    record: z.exactOptional(RecordStateSchema),
});
export type IssueState = z.infer<typeof IssueStateSchema>;

export const PerfWorkflowStateSchema = z.object({
    v: z.literal(1),
    from: z.string(),
    base: z.string(),
    branch: z.string(),
    pr: z.exactOptional(z.int().min(1)),
    prUrl: z.exactOptional(z.string()),
    issues: z.array(IssueStateSchema),
    decisions: z.array(z.string()),
    pending: z.array(z.string()),
});
export type PerfWorkflowState = z.infer<typeof PerfWorkflowStateSchema>;
