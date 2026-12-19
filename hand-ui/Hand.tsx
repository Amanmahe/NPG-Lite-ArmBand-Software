// Animated hand (React). Usage: <Hand gesture="pinch" />  with hand.css loaded.
// gesture: "rest" | "pinch" | "extension" | "flexion" (anything else shows rest).
// glow: outline the hand; defaults to on for every gesture except rest.
import "./hand.css";

const POSES = new Set(["rest", "pinch", "extension", "flexion"]);

type FingerProps = { cls: string; x: number; rot: number; pl: number; pw: number; dl: number; dw: number; ny: number; nrx: number; nry: number };

// Segments overlap by half their width at each joint, so a bent joint stays closed.
function Finger({ cls, x, rot, pl, pw, dl, dw, ny, nrx, nry }: FingerProps) {
  return (
    <g transform={`translate(${x},100) rotate(${rot})`}>
      <g className={`prox ${cls}`}>
        <rect className="skin" x={-pw / 2} y={-pl - pw / 2} width={pw} height={pl + pw / 2} rx={pw / 2} />
        <g transform={`translate(0,${-pl})`}>
          <g className={`dist ${cls}`}>
            <rect className="skin" x={-dw / 2} y={-dl} width={dw} height={dl + dw / 2} rx={dw / 2} />
            <ellipse className="nail" cx={0} cy={ny} rx={nrx} ry={nry} />
          </g>
        </g>
      </g>
    </g>
  );
}

export default function Hand({ gesture, glow }: { gesture: string; glow?: boolean }) {
  const pose = POSES.has(gesture) ? gesture : "rest";
  return (
    <svg className={"handSvg" + ((glow ?? pose !== "rest") ? " glow" : "")} viewBox="0 0 300 260" aria-hidden>
      <defs>
        <linearGradient id="handSkinGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#f3caa2" />
          <stop offset="100%" stopColor="#dfa679" />
        </linearGradient>
      </defs>
      {/* forearm */}
      <rect className="skin" x={-40} y={140} width={140} height={50} rx={18} />
      <g className={`wristGroup pose-${pose}`}>
        {/* wrist + palm */}
        <circle className="skin" cx={100} cy={165} r={25} />
        <rect className="skin" x={95} y={100} width={120} height={95} rx={28} />
        {/* thumb */}
        <g className="thumbBase">
          <g className="prox thumb">
            <rect className="skin" x={-8.5} y={-46.5} width={17} height={46.5} rx={8.5} />
            <g transform="translate(0,-38)">
              <g className="dist thumb">
                <rect className="skin" x={-6.6} y={-26} width={13.2} height={32.6} rx={6.6} />
                <ellipse className="nail" cx={0} cy={-20} rx={3.7} ry={5.7} />
              </g>
            </g>
          </g>
        </g>
        <Finger cls="index" x={132} rot={-6} pl={44} pw={15} dl={32} dw={11.7} ny={-26} nrx={3.3} nry={7} />
        <Finger cls="middle" x={157} rot={0} pl={54} pw={16} dl={38} dw={12.5} ny={-31} nrx={3.5} nry={8.4} />
        <Finger cls="ring" x={182} rot={6} pl={46} pw={15} dl={34} dw={11.7} ny={-27} nrx={3.3} nry={7.4} />
        <Finger cls="pinky" x={203} rot={14} pl={34} pw={13} dl={26} dw={10.1} ny={-20} nrx={2.8} nry={5.7} />
      </g>
    </svg>
  );
}
