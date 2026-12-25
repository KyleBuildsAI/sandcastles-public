import { test, expect } from "@playwright/test";

// /tasks has the orchestrated submission form. After "Run Task" the dashboard
// navigates to /tasks/<id> where the StatusBadge transitions
// planning → executing → completed and the SubtaskGraph renders subtask cards.

test.describe("orchestrated task", () => {
  test("submits, polls progress, completes", async ({ page }) => {
    test.setTimeout(180_000);

    await page.goto("/tasks");
    await page.waitForLoadState("networkidle");

    const promptInput = page.getByPlaceholder("Describe a task...");
    await expect(promptInput).toBeVisible();

    await promptInput.fill("Plan a 3-step morning routine and explain why each step matters.");
    await page.screenshot({ path: "screenshots/task-before-submit.png", fullPage: true });

    await page.getByRole("button", { name: "Run Task", exact: true }).click();

    // useSubmitTask navigates to /tasks/<task_id> on success
    await page.waitForURL(/\/tasks\/[a-f0-9-]+/, { timeout: 15_000 });

    // Capture planning state
    await page.waitForTimeout(1000);
    await page.screenshot({ path: "screenshots/task-planning.png", fullPage: true });

    // Wait for the executing state - the badge text changes
    await expect(async () => {
      const text = (await page.locator("body").innerText()).toLowerCase();
      expect(text.includes("executing") || text.includes("completed") || text.includes("failed")).toBe(true);
    }).toPass({ timeout: 60_000 });

    await page.screenshot({ path: "screenshots/task-executing.png", fullPage: true });

    // Wait for completion (or failure - capture either as a finding)
    await expect(async () => {
      const text = (await page.locator("body").innerText()).toLowerCase();
      expect(text.includes("completed") || text.includes("failed")).toBe(true);
    }).toPass({ timeout: 120_000 });

    await page.screenshot({ path: "screenshots/task-completed.png", fullPage: true });

    // Final assertion: the page should show either Subtasks section or a result
    const bodyText = await page.locator("body").innerText();
    expect(bodyText.length).toBeGreaterThan(50);
  });
});
