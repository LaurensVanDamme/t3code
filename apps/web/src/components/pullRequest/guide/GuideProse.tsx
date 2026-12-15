import type { EnvironmentId } from "@t3tools/contracts";
import { createContext, useContext } from "react";

import { cn } from "~/lib/utils";

import { PullRequestMarkdown, PullRequestMarkdownContext } from "../PullRequestMarkdown";
import { pullRequestAgentProseExtensions } from "../pullRequestMarkdown.logic";

export const GuideProseContext = createContext<{
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
} | null>(null);

export function GuideProse({
  text,
  plain = false,
  className,
}: {
  text: string;
  plain?: boolean;
  className?: string;
}) {
  const context = useContext(GuideProseContext);
  const markdownContext = useContext(PullRequestMarkdownContext);
  if (plain || context === null) return text;
  return (
    <PullRequestMarkdownContext
      value={{
        extensions: pullRequestAgentProseExtensions(markdownContext?.extensions),
        lineBreaks: false,
        threadRef: markdownContext?.threadRef ?? null,
        repository: markdownContext?.repository ?? null,
      }}
    >
      <PullRequestMarkdown
        text={text}
        cwd={context.cwd}
        environmentId={context.environmentId}
        lineBreaks={false}
        className={cn("space-y-0 [&_.chat-markdown]:text-inherit", className)}
      />
    </PullRequestMarkdownContext>
  );
}
