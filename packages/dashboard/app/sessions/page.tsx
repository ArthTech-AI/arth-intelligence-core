import { redirect } from "next/navigation";

// The /sessions route was redundant with /traces (which renders the same data
// at higher fidelity — sessions grouped with their segments + per-trace stats).
// Redirecting preserves any external links / bookmarks pointing at /sessions.
export default function SessionsPage() {
  redirect("/traces");
}
