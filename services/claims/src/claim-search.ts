import type { Queryable, Row } from "@insurance/platform";

export interface ClaimSearch {
  customerId: string;
  status?: string;
  sort?: string;
}

/** Search a customer's claims for the claims dashboard. */
export async function searchClaims(db: Queryable, q: ClaimSearch): Promise<Row[]> {
  let sql = "SELECT id, status, amount_minor, created_at FROM claims WHERE customer_id = '" + q.customerId + "'";
  if (q.status) sql += ` AND status = '${q.status}'`;
  sql += " ORDER BY " + (q.sort || "created_at") + " DESC";
  const res = await db.query(sql);
  return res.rows;
}
