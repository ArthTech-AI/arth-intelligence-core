/**
 * EmptyState team-feature variant — vitest jsdom tests.
 */

import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { EmptyState } from "../empty-state";

afterEach(cleanup);

const BANNED =
  /\b(upgrade|unlock|pro|premium|pricing|contact|buy|free trial|coming soon)\b/i;

function renderTeam() {
  return render(
    <EmptyState
      variant="team-feature"
      what="shared knowledge"
      description="Shared knowledge is available when Arth runs in team mode. Your project knowledge is stored locally."
    />,
  );
}

describe("EmptyState team-feature", () => {
  it("renders a real h2 naming the feature, labelling its section", () => {
    const { container } = renderTeam();
    const h = screen.getByRole("heading", { level: 2 });
    expect(h.textContent).toBe("Team feature: shared knowledge");
    const section = container.querySelector("section")!;
    expect(section.getAttribute("aria-labelledby")).toBe(h.id);
    expect(section.hasAttribute("aria-live")).toBe(false);
    expect(container.querySelector("[aria-live]")).toBeNull();
  });

  it("has no links, buttons or icons", () => {
    const { container } = renderTeam();
    expect(container.querySelectorAll("a, button, svg, img").length).toBe(0);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("contains no banned upsell words in visible text", () => {
    const { container } = renderTeam();
    expect(container.textContent ?? "").not.toMatch(BANNED);
  });

  it("banned-word check is whole-word: 'project' does not match", () => {
    expect("Your project knowledge").not.toMatch(BANNED);
    expect("Go Pro today").toMatch(BANNED);
    expect("Free Trial").toMatch(BANNED);
  });

  it("default copy is also clean", () => {
    const { container } = render(<EmptyState variant="team-feature" />);
    expect(container.textContent ?? "").not.toMatch(BANNED);
  });
});

describe("EmptyState other variants unchanged", () => {
  it("no-data renders title and hint", () => {
    render(<EmptyState title="Nothing" hint="Do x" />);
    expect(screen.getByText("Nothing")).toBeTruthy();
    expect(screen.getByText("Do x")).toBeTruthy();
  });

  it("two team-feature states on one page get distinct heading ids, each labelling its own section", () => {
    const { container } = render(
      <>
        <EmptyState variant="team-feature" what="one" description="First." />
        <EmptyState variant="team-feature" what="two" description="Second." />
      </>,
    );
    const sections = Array.from(container.querySelectorAll("section"));
    const ids = sections.map((sec) => sec.getAttribute("aria-labelledby"));
    expect(new Set(ids).size).toBe(2);
    sections.forEach((sec, i) => {
      expect(sec.querySelector(`h2[id="${ids[i]}"]`)).not.toBeNull();
    });
  });

  it("description uses zinc-400 (7.8:1 on zinc-950, 6.9:1 on zinc-900; zinc-500 was 4.1:1)", () => {
    const { container } = render(<EmptyState variant="team-feature" what="x" description="Desc." />);
    expect(container.querySelector("p")!.className).toContain("text-zinc-400");
  });
});
