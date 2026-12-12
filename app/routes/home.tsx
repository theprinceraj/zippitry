import { ThemeToggle } from "~/components/ui/theme-toggle";

export function meta() {
  return [{ title: "Zippitry" }];
}

export default function Home() {
  return (
    <main className="mx-auto max-w-xl p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Zippitry</h1>
        <ThemeToggle />
      </header>
      <p className="mt-2 text-muted">Coming soon.</p>
    </main>
  );
}
