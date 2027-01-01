const NOOP_DOWNLOAD = async () => {};

export function useArtifactCardDownload() {
  return {
    downloadable: false,
    downloading: false,
    handleDownload: NOOP_DOWNLOAD,
  };
}
