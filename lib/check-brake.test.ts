import { describe, expect, it } from "vitest";
import { CHECK_INTERVAL_MS, CheckBrake } from "./check-brake";

/** A brake on a hand-moved clock, and a check that counts its calls. */
function setup() {
  let now = 1_000_000;
  const brake = new CheckBrake<string>(CHECK_INTERVAL_MS, () => now);
  let calls = 0;
  const check = async () => `answer ${++calls}`;
  return { brake, check, calls: () => calls, move: (ms: number) => (now += ms) };
}

describe("CheckBrake", () => {
  it("is ten seconds", () => {
    expect(CHECK_INTERVAL_MS).toBe(10_000);
  });

  it("makes one check for two presses at once, and both get its answer", async () => {
    const { brake, calls } = setup();
    let finish: (value: string) => void = () => {};
    const slow = () => new Promise<string>((resolve) => (finish = resolve));
    const first = brake.run("clinic-a", slow);
    const second = brake.run("clinic-a", slow);
    finish("stripe says active");
    expect(await first).toEqual({ answer: "stripe says active", fresh: true });
    expect(await second).toEqual({ answer: "stripe says active", fresh: false });
    expect(calls()).toBe(0); // the counting check was never used; one slow check ran
  });

  it("answers a press inside the window with the last answer, and checks again after it", async () => {
    const { brake, check, calls, move } = setup();
    expect(await brake.run("clinic-a", check)).toEqual({ answer: "answer 1", fresh: true });
    move(CHECK_INTERVAL_MS - 1);
    expect(await brake.run("clinic-a", check)).toEqual({ answer: "answer 1", fresh: false });
    expect(calls()).toBe(1);
    move(1);
    expect(await brake.run("clinic-a", check)).toEqual({ answer: "answer 2", fresh: true });
    expect(calls()).toBe(2);
  });

  it("keeps each clinic separate", async () => {
    const { brake, check, calls } = setup();
    await brake.run("clinic-a", check);
    expect(await brake.run("clinic-b", check)).toEqual({ answer: "answer 2", fresh: true });
    expect(calls()).toBe(2);
  });

  it("forgets a failed check, so the next press asks again", async () => {
    const { brake, check, calls } = setup();
    await expect(brake.run("clinic-a", async () => Promise.reject(new Error("unreachable")))).rejects.toThrow();
    expect(await brake.run("clinic-a", check)).toEqual({ answer: "answer 1", fresh: true });
    expect(calls()).toBe(1);
  });
});
