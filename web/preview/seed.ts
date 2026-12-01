/*
 * The preview's account (../.preview.sh): beat / notable-preview, linked to the humane.tools sub
 * $NOTABLE_PREVIEW_HT_SUB, so a local Links bridges to it. Runs at every start; only the link
 * changes when the sub does.
 */
import { join } from "node:path"
import { Accounts } from "../server/src/accounts.ts"

const stateDir = process.env.NOTABLE_STATE_DIR!
const sub = process.env.NOTABLE_PREVIEW_HT_SUB!
const accounts = Accounts.open(join(stateDir, "notable.db"), { memory: 1024, passes: 1, parallelism: 1 })
if (!accounts.userByName("beat")) await accounts.createUser("beat", "notable-preview")
accounts.db.prepare("UPDATE users SET ht_user_id = NULL WHERE ht_user_id = ? AND username <> 'beat'").run(sub)
accounts.db.prepare("UPDATE users SET ht_user_id = ? WHERE username = 'beat'").run(sub)
console.log(`[preview] account beat (password notable-preview), linked to humane.tools sub ${sub}`)
accounts.close()
