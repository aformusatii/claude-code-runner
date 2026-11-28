import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/**
 * Claude's Markdown, rendered without raw HTML. react-markdown drops raw HTML
 * by default and there is no rehype-raw, so a prompt-injected page cannot
 * smuggle markup into the runner's origin. Links open in a new tab.
 */
export function Markdown({ children }: { children: string }) {
  return (
    <div className="text-sm leading-relaxed break-words [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:font-semibold [&_hr]:my-4 [&_hr]:border-border [&_li]:my-0.5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_strong]:font-semibold [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ children: linkChildren, ...props }) => (
            <a
              {...props}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline underline-offset-2"
            >
              {linkChildren}
            </a>
          ),
          pre: ({ children: preChildren }) => (
            <pre className="my-3 overflow-x-auto rounded-lg bg-ink p-3 text-[0.8125rem] leading-relaxed text-ink-foreground">
              {preChildren}
            </pre>
          ),
          code: ({ children: codeChildren, className }) => (
            <code
              className={
                className
                  ? 'font-mono'
                  : 'rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] text-foreground'
              }
            >
              {codeChildren}
            </code>
          ),
          table: ({ children: tableChildren }) => (
            <div className="my-3 overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">{tableChildren}</table>
            </div>
          ),
          th: ({ children: cellChildren }) => (
            <th className="border-b border-border px-2 py-1.5 font-semibold">{cellChildren}</th>
          ),
          td: ({ children: cellChildren }) => (
            <td className="border-b border-border/60 px-2 py-1.5">{cellChildren}</td>
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
