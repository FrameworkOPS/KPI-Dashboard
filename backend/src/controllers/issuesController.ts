import { Response, NextFunction } from 'express';
import { pool } from '../config/database';
import { AuthRequest } from '../middleware/auth';
import { canAccessTeam, accessibleTeams } from '../utils/auth';
import { isTeam } from '../constants/teams';

const VALID_PRIORITIES = ['high', 'medium', 'low'];
const VALID_STATUSES = ['open', 'in_progress', 'solved'];

// Resolves the owner a request asked for. `null` or an empty string means the
// caller explicitly chose "unassigned". Returns false when the id does not
// belong to a user.
async function resolveOwner(ownerId: unknown): Promise<string | null | false> {
  if (ownerId === null || ownerId === '') return null;
  if (typeof ownerId !== 'string') return false;
  try {
    const found = await pool.query('SELECT id FROM users WHERE id = $1', [ownerId]);
    return found.rows[0] ? found.rows[0].id : false;
  } catch {
    // A malformed UUID makes Postgres throw; treat it as an unknown user.
    return false;
  }
}

export async function getIssues(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { team, status } = req.query;
    const user = req.user!;

    const conditions: string[] = [];
    // $1 is always the viewer, used to flag which issues they have already voted on.
    const values: unknown[] = [user.id];
    let paramCount = 2;

    if (team) {
      if (!canAccessTeam(user.role, user.team, team as string, user.teams)) {
        res.status(403).json({ error: 'Access to this team is not allowed' });
        return;
      }
      conditions.push(`i.team = $${paramCount++}`);
      values.push(team);
    } else {
      // People who belong to more than one team see all of their teams, not
      // only the primary one.
      const teams = accessibleTeams(user.role, user.team, user.teams);
      if (teams !== 'all') {
        conditions.push(`i.team = ANY($${paramCount++}::text[])`);
        values.push(teams);
      }
    }

    if (status) {
      conditions.push(`i.status = $${paramCount++}`);
      values.push(status);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT i.*,
         o.first_name AS owner_first_name, o.last_name AS owner_last_name, o.email AS owner_email,
         c.first_name AS creator_first_name, c.last_name AS creator_last_name,
         COALESCE(v.vote_count, 0)::int AS vote_count,
         (uv.user_id IS NOT NULL) AS voted
       FROM issues i
       LEFT JOIN users o ON i.owner_id = o.id
       LEFT JOIN users c ON i.created_by = c.id
       LEFT JOIN (
         SELECT issue_id, COUNT(*)::int AS vote_count FROM issue_votes GROUP BY issue_id
       ) v ON v.issue_id = i.id
       LEFT JOIN issue_votes uv ON uv.issue_id = i.id AND uv.user_id = $1
       ${whereClause}
       ORDER BY
         COALESCE(v.vote_count, 0) DESC,
         CASE i.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 END,
         i.created_at DESC`,
      values
    );

    res.json(result.rows);
  } catch (err) {
    next(err);
  }
}

export async function createIssue(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { description, priority, status, owner_id } = req.body;
    const user = req.user!;
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    // An issue filed without a team lands on the team of the person adding it.
    const team = req.body.team || (isTeam(user.team) ? user.team : undefined);

    if (!team || !title) {
      res.status(400).json({ error: 'team and title are required' });
      return;
    }

    if (!isTeam(team)) {
      res.status(400).json({ error: 'Choose a valid team for this issue' });
      return;
    }

    if (!canAccessTeam(user.role, user.team, team, user.teams)) {
      res.status(403).json({ error: 'Access to this team is not allowed' });
      return;
    }

    if (priority && !VALID_PRIORITIES.includes(priority)) {
      res.status(400).json({ error: `Priority must be one of: ${VALID_PRIORITIES.join(', ')}` });
      return;
    }
    if (status && !VALID_STATUSES.includes(status)) {
      res.status(400).json({ error: `Status must be one of: ${VALID_STATUSES.join(', ')}` });
      return;
    }

    // No owner sent: the issue belongs to the person adding it. An explicit
    // null is a deliberate "unassigned" and is kept that way.
    const owner = owner_id === undefined ? user.id : await resolveOwner(owner_id);
    if (owner === false) {
      res.status(400).json({ error: 'The selected owner no longer exists. Choose another owner.' });
      return;
    }

    const result = await pool.query(
      `INSERT INTO issues (team, title, description, priority, status, owner_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [team, title, description || null, priority || 'medium', status || 'open', owner, user.id]
    );

    res.status(201).json(result.rows[0]);
  } catch (err) {
    next(err);
  }
}

export async function updateIssue(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const { title, description, priority, status, owner_id, team } = req.body;
    const user = req.user!;

    const existing = await pool.query('SELECT * FROM issues WHERE id = $1', [id]);
    if (!existing.rows[0]) {
      res.status(404).json({ error: 'Issue not found' });
      return;
    }

    if (!canAccessTeam(user.role, user.team, existing.rows[0].team, user.teams)) {
      res.status(403).json({ error: 'Access to this team is not allowed' });
      return;
    }

    // Only the fields that were sent are changed, so a field can be cleared
    // (owner unassigned, description emptied) as well as replaced.
    const sets: string[] = [];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    if (title !== undefined) {
      const trimmed = typeof title === 'string' ? title.trim() : '';
      if (!trimmed) {
        res.status(400).json({ error: 'An issue needs a title' });
        return;
      }
      set('title', trimmed);
    }
    if (description !== undefined) set('description', description || null);
    if (priority !== undefined) {
      if (!VALID_PRIORITIES.includes(priority)) {
        res.status(400).json({ error: `Priority must be one of: ${VALID_PRIORITIES.join(', ')}` });
        return;
      }
      set('priority', priority);
    }
    if (status !== undefined) {
      if (!VALID_STATUSES.includes(status)) {
        res.status(400).json({ error: `Status must be one of: ${VALID_STATUSES.join(', ')}` });
        return;
      }
      set('status', status);
    }
    if (team !== undefined && team !== existing.rows[0].team) {
      if (!isTeam(team)) {
        res.status(400).json({ error: 'Choose a valid team for this issue' });
        return;
      }
      if (!canAccessTeam(user.role, user.team, team, user.teams)) {
        res.status(403).json({ error: 'Access to this team is not allowed' });
        return;
      }
      set('team', team);
    }
    if (owner_id !== undefined) {
      const owner = await resolveOwner(owner_id);
      if (owner === false) {
        res.status(400).json({ error: 'The selected owner no longer exists. Choose another owner.' });
        return;
      }
      set('owner_id', owner);
    }

    if (sets.length === 0) {
      res.json(existing.rows[0]);
      return;
    }

    values.push(id);
    const result = await pool.query(
      `UPDATE issues SET ${sets.join(', ')}, updated_at = NOW()
       WHERE id = $${values.length}
       RETURNING *`,
      values
    );

    res.json(result.rows[0]);
  } catch (err) {
    next(err);
  }
}

export async function deleteIssue(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const { id } = req.params;
    const user = req.user!;

    const existing = await pool.query('SELECT * FROM issues WHERE id = $1', [id]);
    if (!existing.rows[0]) {
      res.status(404).json({ error: 'Issue not found' });
      return;
    }

    if (!canAccessTeam(user.role, user.team, existing.rows[0].team, user.teams)) {
      res.status(403).json({ error: 'Access to this team is not allowed' });
      return;
    }

    await pool.query('DELETE FROM issues WHERE id = $1', [id]);
    res.json({ message: 'Issue deleted' });
  } catch (err) {
    next(err);
  }
}

/**
 * Loads an issue and confirms the caller may act on its team, returning null
 * (after sending the response) when it is missing or off limits.
 */
async function loadVotableIssue(req: AuthRequest, res: Response): Promise<{ id: string } | null> {
  const { id } = req.params;
  const user = req.user!;

  const existing = await pool.query('SELECT id, team FROM issues WHERE id = $1', [id]);
  if (!existing.rows[0]) {
    res.status(404).json({ error: 'Issue not found' });
    return null;
  }

  if (!canAccessTeam(user.role, user.team, existing.rows[0].team, user.teams)) {
    res.status(403).json({ error: 'Access to this team is not allowed' });
    return null;
  }

  return existing.rows[0];
}

async function sendTally(res: Response, issueId: string, userId: string): Promise<void> {
  const tally = await pool.query(
    `SELECT COUNT(*)::int AS vote_count,
            COUNT(*) FILTER (WHERE user_id = $2)::int AS own_votes
       FROM issue_votes WHERE issue_id = $1`,
    [issueId, userId]
  );

  res.json({
    issue_id: issueId,
    vote_count: tally.rows[0].vote_count,
    voted: tally.rows[0].own_votes > 0,
  });
}

export async function voteIssue(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const issue = await loadVotableIssue(req, res);
    if (!issue) return;

    const user = req.user!;

    // ON CONFLICT keeps a repeated or retried vote from counting twice.
    await pool.query(
      `INSERT INTO issue_votes (issue_id, user_id) VALUES ($1, $2)
       ON CONFLICT (issue_id, user_id) DO NOTHING`,
      [issue.id, user.id]
    );

    await sendTally(res, issue.id, user.id);
  } catch (err) {
    next(err);
  }
}

export async function unvoteIssue(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const issue = await loadVotableIssue(req, res);
    if (!issue) return;

    const user = req.user!;

    await pool.query('DELETE FROM issue_votes WHERE issue_id = $1 AND user_id = $2', [issue.id, user.id]);

    await sendTally(res, issue.id, user.id);
  } catch (err) {
    next(err);
  }
}
