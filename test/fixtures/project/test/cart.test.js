import assert from "node:assert/strict";
import { test } from "node:test";
import { label, loadCart, total } from "../src/cart.js";

test("total adds cents", () => assert.equal(total([{ cents: 150 }, { cents: 50 }]), 200));
test("label formats the total", () => assert.equal(label([{ cents: 150 }]), "$1.50"));
test("loadCart parses JSON", async () => assert.deepEqual(await loadCart(async () => '{"a":1}'), { a: 1 }));
test("loadCart passes errors through", async () => assert.rejects(loadCart(async () => "{bad"), SyntaxError));
