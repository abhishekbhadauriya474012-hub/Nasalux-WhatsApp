NASALUX DESK  /  3937

Existing desktop installation
Run Enable-Password-Login.cmd once. This adds password storage and deploys
the dashboard only. It does not change the keys, automation or webhook.
Refresh the dashboard and select Owner or Partner. Enter that account's
original key once and create a unique password of 12 to 128 characters.
After setup, sign in with the password alone. The lock icon changes your
password and signs out other sessions for the same account. Each account
sets a separate password. Never share a password, key or installer screen.
If a key or password is lost, use that role's rotate command below. It
invalidates its old credentials and generates a single-use setup key.

New desktop installation

Extract the entire ZIP to a new private folder on the Windows laptop.
Open Preview.html for a sample workspace. It runs offline using fictional data.
Double-click Install-Dashboard.cmd once for live deployment. Use the Windows
account where Wrangler and the Nasalux project are already set up.
The existing D:\AI-Projects\Nasalux-WhatsApp\data\staging\settings.env file
must still be present. No need to open the 3937 local launcher.

The installer deploys a separate Worker named nasalux-desk-3937 and adds two
dashboard tables to the existing Cloudflare D1 database. The panel uses a
public workers.dev sign-in screen. Data requires an authorized session.
The Meta token, API version, sender, excluded test number and two access key
hashes are configured as Worker secrets. The installer checks Meta via GET
and checks both setup keys without messaging customers. The scheduled automation,
DNS, webhook, queue and Shopify settings are left alone.

Save the two generated access keys in a password manager before closing CMD.
The installer saves only the URL in Dashboard-URL.txt. Share the URL and
Partner key privately for one-time setup. Use your Owner key only once. Both users
can view customer details and messages, mark support handled and send real
WhatsApp replies to eligible orders. Each session expires after 12 hours.
Sign out on shared devices. Never send a screenshot of the installer output.

Orders lists COD records available in the automation database. Time filters
use order creation in India. Inbox lists existing conversations. Needs action
includes support and review items. Opening an order does not send anything.
Send is a real manual reply. It needs consent, an eligible phone and a matching
verified inbound within 24 hours. Unmatched messages are review only. A new
reply reopens a handled support case. Mark handled does not change shipping,
order confirmation or reminders. SENT means accepted, not delivered. Check
UNKNOWN or a stuck SENDING message before any further action.

For maintenance, open CMD inside this extracted folder.
  node setup.mjs --disable-partner
  node setup.mjs --rotate-partner
  node setup.mjs --rotate-owner
  node setup.mjs --update
Changing a key invalidates that account's prior sessions on the next request.
Rotating Partner re-enables their access. Update preserves existing login keys.
Keep the extracted folder. Running a fresh install from a second copy will
replace both keys. If setup stops, share only the STOP line for diagnosis.

Local regression tests on Node 24 or later
  node --test tests/panel.test.mjs tests/ui.test.mjs tests/install.test.mjs
Optional browser checks using Playwright with Chromium installed
  node tests/browser.cjs
All test data is synthetic. Neither tests nor preview contact Meta or Shopify.
