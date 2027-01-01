// Two real browsers pairing through a real server. Run `npm run build` first.
import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createRealtimeServer } from "../server/dist/realtime.js";

let server;
async function startServer() {
  server = createRealtimeServer({ roomAttemptsPerWindow: 1000 });
  await new Promise((resolve) => server.httpServer.listen(8080, resolve));
}
test.beforeEach(startServer);
test.afterEach(() => server.close());

const open = [];
test.afterEach(async () => {
  for (const context of open.splice(0)) await context.close();
});

// One "device": its own storage, as on a separate phone or laptop. `slow` throttles file reads so
// a test can act in the middle of a transfer.
async function device(browser, url = "/") {
  const context = await browser.newContext();
  open.push(context);
  await context.addInitScript(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (window.slow) await new Promise((r) => setTimeout(r, 30));
      return read.call(this);
    };
  });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  await page.goto(url);
  // Registered by an effect, so the app is running once this resolves.
  await page.evaluate(() => navigator.serviceWorker.ready);
  return page;
}

const data = (size) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31) % 251));
const asFile = (name, size) => ({ name, mimeType: "application/octet-stream", buffer: data(size) });
const choose = (page, ...files) => page.locator(".fileZone input").setInputFiles(files);
const card = (page, name) => page.locator(".transfer", { hasText: name });
const filesReady = (page) => expect(page.locator(".sideStatus")).toContainText("Files ready");

async function sendText(from, to, text) {
  await from.getByPlaceholder("Paste or type something…").fill(text);
  await from.getByRole("button", { name: "Send text" }).click();
  await expect(to.locator(".received pre")).toHaveText(text);
}

const inviteLink = async (host) => host.locator(".invite").getAttribute("data-link");

async function pairByLink(browser) {
  const host = await device(browser);
  await host.getByRole("button", { name: "Create a room" }).click();
  const link = await inviteLink(host);
  const guest = await device(browser);
  await guest.goto(link);
  await host.getByRole("button", { name: "Allow" }).click();
  await filesReady(host);
  await filesReady(guest);
  return { host, guest, link };
}

async function expectContent(page, name, size) {
  await expect(card(page, name)).toContainText("Received");
  const download = page.waitForEvent("download");
  await card(page, name).getByRole("link", { name: "Download" }).click();
  expect((await readFile(await (await download).path())).equals(data(size))).toBe(true);
}

test("join link: approval, text and a verified file", async ({ browser }) => {
  const host = await device(browser);
  await host.getByRole("button", { name: "Create a room" }).click();
  const link = await inviteLink(host);
  expect(new URL(link).search).toBe("");
  // Text written before anyone joins is delivered after approval, not before.
  await host.getByPlaceholder("Paste or type something…").fill("early");
  await host.getByRole("button", { name: "Send text" }).click();

  const guest = await device(browser, link);
  await expect(host.getByRole("button", { name: "Allow" })).toBeVisible();
  await expect(guest.locator(".received pre")).not.toHaveText("early");
  await host.getByRole("button", { name: "Allow" }).click();
  await expect(guest.locator(".received pre")).toHaveText("early");
  await filesReady(host);
  await expect(host.locator(".sideStatus")).toContainText("direct");

  await sendText(guest, host, "hello from the guest");
  await choose(host, asFile("photo.bin", 3_000_000));
  await expect(card(host, "photo.bin")).toContainText("Sent");
  await expectContent(guest, "photo.bin", 3_000_000);
  expect([...host.errors, ...guest.errors]).toEqual([]);
});

test("typed code: both screens show the same number", async ({ browser }) => {
  const host = await device(browser);
  await host.getByRole("button", { name: "Create a room" }).click();
  const code = await host.locator(".sideRoom strong").textContent();
  const guest = await device(browser);
  await guest.getByPlaceholder("000000").fill(code);
  await guest.getByRole("button", { name: "Join" }).click();

  const number = await host.locator(".sas").textContent();
  await expect(guest.locator(".sas")).toHaveText(number);
  await host.getByRole("button", { name: "Codes match" }).click();
  await guest.getByRole("button", { name: "Codes match" }).click();
  await sendText(host, guest, "verified");
  await filesReady(guest);
});

test("a denied device gets nothing", async ({ browser }) => {
  const host = await device(browser);
  await host.getByRole("button", { name: "Create a room" }).click();
  const link = await inviteLink(host);
  await host.getByPlaceholder("Paste or type something…").fill("private");
  await host.getByRole("button", { name: "Send text" }).click();
  const guest = await device(browser);
  await guest.goto(link);
  await host.getByRole("button", { name: "Deny" }).click();
  await expect(guest.locator(".error")).toContainText("did not allow");
  await expect(guest.getByRole("button", { name: "Create a room" })).toBeVisible();
  await expect(guest.locator("body")).not.toContainText("private");
  await expect(host.locator(".invite")).toBeVisible();
});

for (const who of ["sender", "receiver"])
  test(`the ${who} can cancel, and the next file still goes`, async ({ browser }) => {
    const { host, guest } = await pairByLink(browser);
    await host.evaluate(() => (window.slow = true));
    await choose(host, asFile("big.bin", 8_000_000), asFile("small.bin", 2000));
    await expect(card(guest, "big.bin")).toContainText(/[1-9]\d?%/);
    const side = who === "sender" ? host : guest;
    await card(side, "big.bin").getByRole("button", { name: "Cancel" }).click();
    await expect(card(host, "big.bin")).toContainText("Cancelled");
    await expect(card(guest, "big.bin")).toContainText("Cancelled");
    await expectContent(guest, "small.bin", 2000);
  });

test("a server restart does not interrupt a transfer", async ({ browser }) => {
  const { host, guest } = await pairByLink(browser);
  await host.evaluate(() => (window.slow = true));
  await choose(host, asFile("long.bin", 8_000_000));
  await expect(card(guest, "long.bin")).toContainText(/[1-9]\d?%/);
  await server.close();
  await startServer();
  await expectContent(guest, "long.bin", 8_000_000);
  await expect(card(host, "long.bin")).toContainText("Sent");
  // Both find each other again, without being asked to approve.
  await expect(host.locator(".sideStatus")).toContainText("Connected");
  await sendText(host, guest, "back again");
});

test("an interrupted file resumes when the sender reloads and picks it again", async ({
  browser,
}) => {
  const { host, guest, link } = await pairByLink(browser);
  await host.evaluate(() => (window.slow = true));
  // The file keeps its modification time, as a real one would.
  const pick = () =>
    host.locator(".fileZone input").evaluate((input) => {
      const bytes = new Uint8Array(8_000_000).map((_, i) => (i * 31) % 251);
      const files = new DataTransfer();
      files.items.add(new File([bytes], "resume.bin", { lastModified: 1 }));
      input.files = files.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  await pick();
  await expect(card(guest, "resume.bin")).toContainText(/[3-9]\d%/);
  await host.goto("about:blank");
  await expect(card(guest, "resume.bin")).toContainText("Paused");

  const code = new URLSearchParams(new URL(link).hash.slice(1)).get("room");
  await host.goto("/");
  await host.getByPlaceholder("000000").fill(code);
  await host.getByRole("button", { name: "Join" }).click();
  await host.getByRole("button", { name: "Codes match" }).click();
  await guest.getByRole("button", { name: "Codes match" }).click();
  await filesReady(host);
  await host.evaluate(() => (window.slow = true));
  await pick();
  const first = await card(guest, "resume.bin")
    .filter({ hasNotText: "Paused" })
    .locator(".progress i")
    .getAttribute("style");
  expect(parseInt(first.replace(/\D/g, ""))).toBeGreaterThanOrEqual(30);
  await expectContent(guest, "resume.bin", 8_000_000);
  await expect(guest.locator(".transfer")).toHaveCount(1);
});

test("remembered devices reconnect in one click, across a restart", async ({ browser }) => {
  const { host, guest } = await pairByLink(browser);
  await host.getByRole("button", { name: "Remember this device" }).click();
  await guest.getByRole("button", { name: "Remember", exact: true }).click();
  await expect(host.locator(".toast")).toContainText("remembered");
  await host.getByRole("button", { name: "Leave room" }).click();
  await guest.getByRole("button", { name: "Leave room" }).click();
  await server.close();
  await startServer();
  await host.reload();
  await guest.reload();

  await expect(host.locator(".device")).toContainText("Online");
  await host.locator(".deviceMain").click();
  // The other device joins by itself, with no code and no prompt.
  await filesReady(host);
  await filesReady(guest);
  await sendText(guest, host, "no code needed");
});

test("content from the Share menu and the clipboard is sent", async ({ browser }) => {
  const { host, guest } = await pairByLink(browser);
  await host.evaluate(() => {
    const files = new DataTransfer();
    files.items.add(new File(["png"], "screenshot.png", { type: "image/png" }));
    window.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files }));
  });
  await expect(card(guest, "screenshot.png")).toContainText("Received");

  // What the phone's share sheet does: a form POST that only the service worker can answer.
  const phone = await device(browser);
  await phone.reload();
  await phone.evaluate(() => {
    const form = Object.assign(document.createElement("form"), {
      action: "/share-target",
      method: "post",
      enctype: "multipart/form-data",
    });
    const text = Object.assign(document.createElement("input"), { name: "text", value: "a link" });
    const input = Object.assign(document.createElement("input"), { name: "files", type: "file" });
    const files = new DataTransfer();
    files.items.add(new File(["shared bytes"], "shared.txt", { type: "text/plain" }));
    input.files = files.files;
    form.append(text, input);
    document.body.append(form);
    form.submit();
  });
  await expect(card(phone, "shared.txt")).toContainText("Waiting");
  await phone.getByRole("button", { name: "Create a room" }).click();
  await expect(phone.getByPlaceholder("Paste or type something…")).toHaveValue("a link");
  const other = await device(browser);
  await other.goto(await inviteLink(phone));
  await phone.getByRole("button", { name: "Allow" }).click();
  await expect(card(other, "shared.txt")).toContainText("Received");
});
