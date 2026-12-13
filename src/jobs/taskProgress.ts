// Floating point division preserves small sample fractions that SQL decimal
// division would round. Keep this consistent with RenderJob.getProgress().
export const TASK_PROGRESS_SQL =
  'AVG(CASE WHEN task.status = :completedStatus THEN 1 ELSE 1e0 * task.currentSpp / task.spp END)';
