import { expect, test, devices, type Browser, type Page } from "@playwright/test";

/**
 * Poker Chips in real browsers: two phones and a table screen on one room,
 * and one phone passed round with no room at all.
 *
 * What only a browser can say: that the join link works, that each phone is
 * offered its own buttons at the right moment, that the leader's award pays
 * on every screen, and that a refresh comes back to the same table.
 */

const PHONE = devices["Pixel 7"];

async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext(PHONE);
  return context.newPage();
}

/** Ada makes a room from the home screen and picks Poker Chips. */
async function hostChips(page: Page): Promise<string> {
  await page.goto("/");
  await page.getByRole("button", { name: /join with code/i }).click();
  await page.getByLabel(/your name/i).fill("Ada");
  await page.getByRole("button", { name: /make a room/i }).click();
  await expect(page).toHaveURL(/\/room\/[A-Z]{4}$/);
  const tile = page.getByRole("button", { name: /^poker chips/i });
  if (!(await tile.isVisible())) await page.getByRole("button", { name: /change game/i }).click();
  await tile.click();
  return new URL(page.url()).pathname.split("/").pop()!;
}

/** Somebody opens the link (what the QR code holds) and types their name. */
async function joinByLink(page: Page, code: string, who: string) {
  await page.goto(`/room/${code}`);
  await page.getByLabel(/your name/i).fill(who);
  await page.getByRole("button", { name: /join room/i }).click();
  await expect(page.getByText(code, { exact: true })).toBeVisible();
}

/**
 * Presses a button that moves the table at a person's pace. A screen ignores
 * a second such press within half a second as a double tap, and a test is
 * quick enough to make one: when a player is first to act on the next street,
 * and when the leader made the river's last check and pays the pot at once
 * (which side of the random button Ada is on decides that).
 */
async function press(page: Page, name: RegExp) {
  await page.waitForTimeout(600);
  await page.getByRole("button", { name }).click();
}

/** The phone the table is waiting on: the one offered `choice`. */
async function offered(pages: Page[], choice: RegExp): Promise<Page> {
  let who: Page | undefined;
  await expect
    .poll(async () => {
      for (const page of pages) {
        if (await page.getByRole("button", { name: choice }).isVisible()) {
          who = page;
          return true;
        }
      }
      return false;
    })
    .toBe(true);
  return who!;
}

test.describe("Poker Chips", () => {
  test("two phones and a table screen play a hand to the leader's award", async ({ browser }) => {
    const ada = await phone(browser);
    const code = await hostChips(ada);
    // On a phone the QR code waits behind its button.
    await expect(ada.getByRole("img", { name: /qr code/i })).toBeHidden();
    await ada.getByRole("button", { name: /qr code/i }).click();
    await expect(ada.getByRole("img", { name: /qr code/i })).toBeVisible();

    const bo = await phone(browser);
    await joinByLink(bo, code, "Bo");

    // The TV: a wide window that asks to be the table screen.
    const wall = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const tv = await wall.newPage();
    await joinByLink(tv, code, "TV");
    await tv.getByRole("switch", { name: /table screen/i }).click();
    await expect(ada.getByRole("list", { name: "Table screens" })).toContainText("TV");

    await ada.getByRole("button", { name: /start poker chips/i }).click();
    for (const page of [ada, bo, tv]) {
      await expect(page.getByRole("list", { name: "Players" }).getByRole("listitem")).toHaveCount(2);
    }
    await expect(tv.getByRole("button", { name: /^(call|check|fold)/i })).toHaveCount(0);

    // Heads-up: the button calls first, the big blind checks its option, and
    // the big blind acts first on every street after.
    const button = await offered([ada, bo], /^call \d/i);
    const blind = button === ada ? bo : ada;
    await press(button, /^call \d/i);
    await press(blind, /^check$/i);
    for (const street of ["Flop", "Turn", "River"]) {
      await expect(tv.getByText(street, { exact: true })).toBeVisible();
      await press(blind, /^check$/i);
      await press(button, /^check$/i);
    }

    // The showdown is the leader's to say.
    await expect(bo.getByText(/Ada is saying who won/)).toBeVisible();
    await ada.getByRole("button", { name: "Bo", exact: true }).click();
    await press(ada, /^pay bo/i);
    for (const page of [ada, tv]) await expect(page.getByText(/Bo won 20/).first()).toBeVisible();

    // A refresh comes straight back to the table, with the chips as they were.
    await bo.reload();
    await expect(bo.getByRole("list", { name: "Players" })).toContainText("1,010");

    await bo.getByRole("button", { name: /hand history/i }).click();
    await expect(bo.getByRole("region", { name: "Hand 1" })).toContainText("You won 20");

    // The end of the night: everybody's chips, in the lobby.
    await ada.getByRole("button", { name: /settings/i }).click();
    await ada.getByRole("button", { name: /end the game for everyone/i }).click();
    await ada.getByRole("button", { name: "End game", exact: true }).click();
    const summary = ada.getByRole("region", { name: "Chip summary" });
    await expect(summary.getByRole("row", { name: /^Bo / })).toContainText("+10");

    for (const page of [ada, bo, tv]) await page.context().close();
  });

  test("one phone passed round keeps its night through a refresh", async ({ browser }) => {
    const page = await phone(browser);
    await page.goto("/play/pokerchips");
    await page.getByLabel("Name of player 1").fill("Ada");
    await page.getByLabel("Name of player 2").fill("Bo");
    await page.getByRole("button", { name: /start the night/i }).click();

    await expect(page.getByText(/'s turn\./)).toBeVisible();
    await page.getByRole("button", { name: /^fold$/i }).click();
    await expect(page.getByRole("button", { name: /deal hand 2/i })).toBeVisible();

    await page.reload();
    await expect(page.getByRole("button", { name: /deal hand 2/i })).toBeVisible();
    await expect(page.getByRole("list", { name: "Players" })).toContainText("1,005");

    await page.context().close();
  });
});
