import type { SyntheticEvent } from "react";
import { OpenUIActionProvider } from "../../openui/action-context";
import { OpenUIBlock } from "../../openui/openui-block";
import { MessageMarkdown } from "../../primitives/message-markdown";
import type { VisibleFragment } from "./timeline-visible-text";

const READ_ONLY = { enabled: false, send: () => undefined };
const NO_TAGS = {};
const TEXT_COMPONENTS = {
  a: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  img: ({ alt }: { alt?: string }) => <span>{alt}</span>,
};
const noUrl = () => "";

function renderMarkdown(text: string) {
  return text ? (
    <MessageMarkdown
      allowedTags={NO_TAGS}
      components={TEXT_COMPONENTS}
      isStreaming={false}
      mode="static"
      text={text}
      urlTransform={noUrl}
    />
  ) : null;
}

function preventNavigation(event: SyntheticEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest("a,form")) event.preventDefault();
}

/** Render shell-owned Markdown and OpenUI with no URL or submission action handler. */
export function TimelineResultView({ fragments }: { fragments: readonly (VisibleFragment & { id: string })[] }) {
  return (
    <OpenUIActionProvider value={READ_ONLY}>
      <div onClickCapture={preventNavigation} onAuxClickCapture={preventNavigation} onSubmitCapture={preventNavigation}>
        {fragments.map(({ id, markdown, openUI }) =>
          openUI ? (
            <OpenUIBlock
              key={id}
              document={openUI}
              fallbackText={markdown}
              isStreaming={!openUI.complete}
              renderText={renderMarkdown}
            />
          ) : (
            <div key={id}>{renderMarkdown(markdown)}</div>
          ),
        )}
      </div>
    </OpenUIActionProvider>
  );
}

export function TimelineReadOnly({ children }: { children: React.ReactNode }) {
  return <OpenUIActionProvider value={READ_ONLY}>{children}</OpenUIActionProvider>;
}
