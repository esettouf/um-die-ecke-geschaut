import { assert, group, test } from "./harness.js";
import { ActiveClock, formatDuration } from "../../js/clock.js";

group("Spielzeit", () => {
  test("formatDuration: Minuten und Sekunden, ab einer Stunde mit Stunden", () => {
    assert.equal(formatDuration(0), "00:00");
    assert.equal(formatDuration(999), "00:00");
    assert.equal(formatDuration(75_000), "01:15");
    assert.equal(formatDuration(3_725_000), "1:02:05");
    assert.equal(formatDuration(100 * 3_600_000), "100:00:00");
    assert.equal(formatDuration(-5), "00:00");
    assert.equal(formatDuration(undefined), "00:00");
  });

  test("ActiveClock zählt nur die Zeit, in der sie lief", () => {
    let time = 0;
    const clock = new ActiveClock(0, () => time);
    clock.tick(false);
    time = 1_000;
    assert.equal(clock.tick(true), 0); // davor stand sie still
    time = 3_000;
    assert.equal(clock.tick(true), 2_000);
    time = 4_000;
    assert.equal(clock.tick(false), 3_000); // zählt bis zum Anhalten
    time = 9_000;
    assert.equal(clock.tick(false), 3_000);
  });

  test("Standby oder gedrosselte Tabs blähen die Zeit nicht auf", () => {
    let time = 0;
    const clock = new ActiveClock(0, () => time);
    clock.tick(true);
    time = 3_600_000;
    assert.equal(clock.tick(true), 5_000);
  });

  test("Startwert wird übernommen, Unsinn wird zu 0", () => {
    assert.equal(new ActiveClock(42_000).tick(false), 42_000);
    assert.equal(new ActiveClock(undefined).tick(false), 0);
    assert.equal(new ActiveClock("kaputt").tick(false), 0);
    assert.equal(new ActiveClock(-10).tick(false), 0);
  });
});
