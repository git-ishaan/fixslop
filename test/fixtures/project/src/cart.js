import { formatPrice } from "./price.js";

export function total(items) {
  let sum = 0;
  // loop over items
  for (const item of items) sum += item.cents;
  // return the sum
  return sum;
}

export function label(items) {
  console.log("label for", items.length);
  const cents = total(items);
  debugger;
  return formatPrice(cents);
}

export async function loadCart(read) {
  try {
    const raw = await read();
    return JSON.parse(raw);
  } catch (err) {
    throw err;
  }
}
