// Manual helper: register a throwaway user and print the createLeague voucher
// the backend signs. Run with `deno run -A print_voucher.ts` against a running
// local stack (dev/up.sh).
import { Api } from "./src/client.ts";
import { createTestUser } from "./src/auth.ts";
import * as config from "./src/config.ts";

const api = new Api(config.BASE_URL);
async function run() {
  await createTestUser(api);
  await api.register(`test-vouch-user-${crypto.randomUUID().slice(0, 8)}`, 0);
  const resp = await api.createLeague({
    name: "Voucher Test " + Date.now(),
    entry_code: "ABCD12",
    enrollment_start: new Date(),
    enrollment_end: new Date(Date.now() + 1000 * 60 * 60),
    end_time: new Date(Date.now() + 1000 * 60 * 60 * 24),
    entry_fee: 10,
    wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    mode: "auto"
  });
  console.log(JSON.stringify(resp, null, 2));
}
run();
