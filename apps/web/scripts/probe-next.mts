const base = process.env.NEXT_INTERNAL_ORIGIN ?? "http://localhost:3011";
const r = await fetch(base + "/login", { redirect: "manual" });
console.log("probe", base, r.status);
