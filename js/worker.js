// Runs the optimizer off the main thread so the page stays responsive.
import { optimize } from "./optimizer.js";

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ id: data.id, result: optimize(data.input) });
  } catch (err) {
    self.postMessage({ id: data.id, error: err.message });
  }
};
