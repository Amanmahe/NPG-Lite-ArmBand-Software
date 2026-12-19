// TensorFlow.js, the TFLite WebAssembly runtime and JSZip are loaded as
// classic <script>s from /public/vendor (see app/layout.tsx), so they are globals.
/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  // eslint-disable-next-line no-var
  var tf: any;
  // eslint-disable-next-line no-var
  var tflite: any;
  // eslint-disable-next-line no-var
  var JSZip: any;
}
export {};
