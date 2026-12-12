# SQLite Forms 1.0.0: local declaration boundary

The `src/sqlite/forms.ts` declarations implement the public Takoform
`SQLiteDatabase`, `SQLiteMigrationSet`, and `SQLiteMigrationApplication` 1.0.0
URLs as Host Form descriptors. Their specifications are frozen at
`takoform-forms` commit `fda21a944123654a533a15865d69a72231ec7298`.

All three descriptors remain `listed: false`. This code validates the closed,
immutable public `spec` shapes, declares Application references to the exact
versioned Database and MigrationSet Forms, and checks that referenced Resources
have complete confirmed observations. Core's reference machinery checks UID
existence, Form URL, reference cycles, and live reference deletion protection.
The Application opts into `resource-busy` for pending referenced Forms, retains
both references after a terminal failure even if its effect was `none`, and
holds a durable per-organization Database UID lock from admission until
terminal Operation settlement. An unknown result remains pending and keeps
the lock. Each Form opts into only the requested terminal failure codes that
its frozen specification permits; other target failures retain Core's generic
error projection.

The existing organization-level `Grants.write` check applies to Application
admission. This Host has no resource-specific grant model; the Form validation
hook does not grant database write authority. Core rejects the presence of
`privateInputs`, including `{}`, for these non-private Forms before accepting
an Operation.

The [local target](sqlite.md) implements file and receipt recovery for a
bounded single-host deployment. The admission tests cover declaration and
Core behavior. They do not establish isolated production placement, origin
fetch policy, full-size backup, per-resource permissions or complete native
SQL and PRAGMA conformance. Keep discovery disabled pending that qualification.
