// Reading `Artefak:` delivery lines from answer text.

export interface ArtifactReportLine {
  path: string;
  start: number;
  end: number;
}

/** Delivery lines in answer prose, with offsets for rendering the resulting links. */
export function artifactReportLines(text: string): ArtifactReportLine[] {
  let fence: string | undefined;
  let offset = 0;
  const reports: ArtifactReportLine[] = [];
  for (const line of text.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (marker && !fence) fence = marker[1];
    else if (marker && fence && marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
    else if (!fence) {
      const report = /^Artefak:[ \t]+(`?)(\/[^\r\0`]+)\1[ \t]*$/i.exec(line.trimEnd());
      if (report) reports.push({ path: report[2].trim(), start: offset, end: offset + line.length + 1 });
    }
    offset += line.length + 1;
  }
  return reports;
}
