import { z } from 'zod';

import type { Db } from '../db.js';

export const WorkflowDefinitionRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  name: z.string(),
  created_at: z.string(),
});
export type WorkflowDefinitionRow = z.infer<typeof WorkflowDefinitionRowSchema>;

export interface InsertWorkflowDefinitionInput {
  id: string;
  project_id: string;
  name: string;
  created_at: string;
}

export function insertOrGetWorkflowDefinition(
  db: Db,
  input: InsertWorkflowDefinitionInput,
): WorkflowDefinitionRow {
  db.prepare(
    `INSERT OR IGNORE INTO workflow_definitions (id, project_id, name, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(input.id, input.project_id, input.name, input.created_at);
  const row = getWorkflowDefinition(db, input.id);
  if (!row) {
    const byName = db
      .prepare('SELECT * FROM workflow_definitions WHERE project_id = ? AND name = ?')
      .get(input.project_id, input.name);
    if (byName) return WorkflowDefinitionRowSchema.parse(byName);
    throw new Error(`insertOrGetWorkflowDefinition: row missing after insert (id=${input.id})`);
  }
  if (row.project_id !== input.project_id || row.name !== input.name) {
    throw new Error(`insertOrGetWorkflowDefinition: immutable identity collision (id=${input.id})`);
  }
  return row;
}

export function getWorkflowDefinition(db: Db, id: string): WorkflowDefinitionRow | null {
  const row = db.prepare('SELECT * FROM workflow_definitions WHERE id = ?').get(id);
  return row ? WorkflowDefinitionRowSchema.parse(row) : null;
}
