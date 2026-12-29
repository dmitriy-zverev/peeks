import * as React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { ExternalLink } from "lucide-react";
import { open as openExternal } from "@tauri-apps/plugin-shell";

import { CopyButton } from "@/components/CopyButton";
import { useT, type Translate } from "@/lib/i18n";

function extractText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

async function openLink(href: string) {
  try {
    await openExternal(href);
  } catch {
    window.open(href, "_blank", "noopener,noreferrer");
  }
}

function buildComponents(t: Translate): Components {
  return {
  pre({ children }) {
    const child = React.Children.toArray(children)[0];
    if (
      !React.isValidElement<{ className?: string; children?: React.ReactNode }>(
        child,
      )
    ) {
      return <pre>{children}</pre>;
    }
    const className = child.props.className ?? "";
    const language = /language-([\w+-]+)/.exec(className)?.[1];
    const code = extractText(child.props.children).replace(/\n$/, "");
    return (
      <div className="code-block my-2 overflow-hidden rounded-lg border border-border/70 bg-code-background text-code-foreground">
        <div className="flex h-7 items-center justify-between border-b border-border/60 bg-code-header pl-3 pr-1">
          <span className="font-mono fs-ui-xs font-medium uppercase tracking-wider text-muted-foreground">
            {language ?? t("markdown.code")}
          </span>
          <CopyButton
            text={code}
            label={t("common.copyCode")}
            copiedLabel={t("common.codeCopied")}
            className="h-5 fs-ui-xs"
          />
        </div>
        <pre className="m-0 overflow-x-auto p-3 font-mono fs-code leading-[1.55]">
          <code className={className}>{child.props.children}</code>
        </pre>
      </div>
    );
  },
  a({ href, children, ...props }) {
    return (
      <a
        {...props}
        href={href}
        className="inline-flex items-baseline gap-0.5 font-medium text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
        onClick={(event) => {
          event.preventDefault();
          if (href) void openLink(href);
        }}
      >
        {children}
        <ExternalLink className="size-2.5 opacity-60" />
      </a>
    );
  },
  table({ children }) {
    return (
      <div className="my-2 overflow-x-auto rounded-md border border-border/70">
        <table className="w-full border-collapse fs-ui">{children}</table>
      </div>
    );
  },
  };
}

export const Markdown = React.memo(function Markdown({
  children,
}: {
  children: string;
}) {
  const t = useT();
  const components = React.useMemo(() => buildComponents(t), [t]);
  return (
    <div className="markdown select-text">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
});
