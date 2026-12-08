const routes = [
  { path: "/orders", title: "Orders" },
  { path: "/orders/:id", title: "Order" },
  { path: "/settings", title: "Settings" }
];

export function titleFor(path) {
  const hit = routes.find((route) => route.path === path);
  return hit ? hit.title : "Not found";
}

export async function loadOrders() {
  const response = await fetch("/api/orders");
  return response.json();
}
