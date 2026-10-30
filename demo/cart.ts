export interface Item {
  cents: number;
}

export function total(items: Item[]): number {
  let sum = 0;
  // loop over items
  for (const item of items) sum += item.cents;
  // return the sum
  return sum;
}

export function label(items: Item[]): string {
  console.log("items", items);
  return `$${(total(items) / 100).toFixed(2)}`;
}

export async function loadCart(url: string) {
  try {
    const res = await fetch(url);
    return await res.json();
  } catch (err) {
    throw err;
  }
}

export function save(items: Item[]) {
  try {
    localStorage.setItem("cart", JSON.stringify(items));
  } catch {}
  // ... rest of implementation
}
