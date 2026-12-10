import { afterEach, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ProjectLabel } from "./ProjectLabel";

afterEach(() => { cleanup(); localStorage.clear(); });

it("renders the name in the project colour", () => {
  render(<ProjectLabel name="Scout" color="rgb(10, 20, 30)" />);
  expect(screen.getByText("Scout").style.color).toBe("rgb(10, 20, 30)");
});
it("follows the stored uppercase setting unless told otherwise", () => {
  localStorage.setItem("freddai.projectNameUppercase", "true");
  render(<ProjectLabel name="Scout" />);
  expect(screen.getByText("SCOUT")).toBeTruthy();
  cleanup();
  render(<ProjectLabel name="Scout" uppercase={false} />);
  expect(screen.getByText("Scout")).toBeTruthy();
});
