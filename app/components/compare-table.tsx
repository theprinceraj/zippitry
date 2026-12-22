import { Fragment } from "react";

import { type Tool, TOPICS, zippitryFacts } from "~/lib/comparisons";

const cell = "border-b border-border px-2 py-4 text-left wrap-anywhere sm:px-3 align-top";

// Zippitry and `tools` side by side, one row per topic. One tool fits a phone; several scroll
// sideways, so the area can be focused and scrolled with the keyboard.
export function CompareTable({
  tools,
  host,
  label,
}: {
  tools: Tool[];
  host: string;
  label: string;
}) {
  const zippitry = zippitryFacts(host);
  return (
    <section
      aria-label={label}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area needs focus
      tabIndex={0}
      className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <table
        className={`w-full border-collapse ${tools.length > 1 ? "min-w-5xl" : "table-fixed text-sm sm:text-base"}`}
      >
        <thead>
          <tr>
            <td className={`${cell} w-20 sm:w-36`} />
            <th scope="col" className={`${cell} bg-tint text-tint-ink`}>
              Zippitry
            </th>
            {tools.map((tool) => (
              <th key={tool.slug} scope="col" className={cell}>
                {tool.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TOPICS.map(({ key, label: topic }) => (
            <tr key={key}>
              <th scope="row" className={`${cell} pl-0 sm:pl-0 font-semibold`}>
                {topic}
              </th>
              <td className={`${cell} bg-tint text-tint-ink`}>{zippitry[key]}</td>
              {tools.map((tool) => (
                <td key={tool.slug} className={cell}>
                  {tool.facts[key].text}
                  {tool.facts[key].sources.map((source, i) => (
                    <Fragment key={source}>
                      {" "}
                      <a
                        className="text-sm whitespace-nowrap text-muted underline hover:text-ink"
                        href={source}
                        aria-label={`Source ${i + 1}: ${tool.name}, ${topic}`}
                      >
                        Source{i > 0 && ` ${i + 1}`}
                      </a>
                    </Fragment>
                  ))}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
