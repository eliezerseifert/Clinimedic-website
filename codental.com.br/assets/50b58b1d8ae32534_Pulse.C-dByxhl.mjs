import{t as e}from"./rolldown-runtime.Dh6celcD.mjs";import{c as t,d as n,l as r,u as i,w as a,y as o}from"./react.D02DfDq4.mjs";import{D as s,G as c,r as l}from"./framer.BUENgopU.mjs";function u(e){let{innerColor:t,outerColor:a,size:s,innerSize:c,pulseScale:l,speed:u,smoothness:d,outerBlur:f,outerSoftness:p,innerGlow:m}=e,h=`pulse-solid-${o().replace(/:/g,``)}`,g=(1.8/Math.max(.1,u)).toFixed(2),_=Math.max(0,Math.min(1,d)),v=_>=.5?`cubic-bezier(0.22, 1, 0.36, 1)`:`cubic-bezier(0.2, 0.8, 0.2, 1)`,y=.55+_*.25,b=Math.max(0,Math.min(60,p));return n(r,{children:[i(`style`,{children:`
                .${h}{
                    position:relative;
                    width:${s}px;
                    height:${s}px;
                    transform: translateZ(0);
                }

                .${h} .pulse{
                    position:absolute;
                    left:50%;
                    top:50%;
                    width:${c}px;
                    height:${c}px;
                    transform: translate(-50%, -50%) scale(1);
                    border-radius:999px;
                    background:${a};
                    opacity:${y};
                    filter: blur(${f}px);
                    will-change: transform, opacity;

                    /* Bordas mais suaves sem “vazar” em formato de arco */
                    -webkit-mask-image: radial-gradient(circle,
                        rgba(0,0,0,1) ${Math.max(10,100-b)}%,
                        rgba(0,0,0,0) 100%
                    );
                    mask-image: radial-gradient(circle,
                        rgba(0,0,0,1) ${Math.max(10,100-b)}%,
                        rgba(0,0,0,0) 100%
                    );

                    animation: ${h}-pulse ${g}s ${v} infinite;
                }

                .${h} .center{
                    position:absolute;
                    left:50%;
                    top:50%;
                    width:${c}px;
                    height:${c}px;
                    transform: translate(-50%, -50%);
                    border-radius:999px;
                    background:${t};
                    box-shadow: ${m?`0 0 ${Math.round(c*.9)}px ${t}55`:`none`};
                }

                @keyframes ${h}-pulse{
                    0%   { transform: translate(-50%, -50%) scale(1); opacity:${y}; }
                    70%  { transform: translate(-50%, -50%) scale(${l}); opacity:${y*.35}; }
                    100% { transform: translate(-50%, -50%) scale(${l}); opacity:0; }
                }

                @media (prefers-reduced-motion: reduce){
                    .${h} .pulse{ animation:none; opacity:${y*.4}; transform: translate(-50%, -50%) scale(${Math.max(1.2,l*.55)}); }
                }
            `}),n(`div`,{className:h,children:[i(`div`,{className:`pulse`}),i(`div`,{className:`center`})]})]})}var d=e((()=>{t(),a(),c(),s(u,{innerColor:{type:l.Color,title:`Cor interna`,defaultValue:`#2563EB`},outerColor:{type:l.Color,title:`Cor externa`,defaultValue:`rgba(37, 99, 235, 0.35)`},size:{type:l.Number,title:`Tamanho`,defaultValue:64,min:12,max:600,step:1},innerSize:{type:l.Number,title:`Miolo`,defaultValue:14,min:4,max:300,step:1},pulseScale:{type:l.Number,title:`Expansão`,defaultValue:5.2,min:1.2,max:14,step:.05},speed:{type:l.Number,title:`Velocidade`,defaultValue:1,min:.25,max:4,step:.05},smoothness:{type:l.Number,title:`Suavidade`,defaultValue:.75,min:0,max:1,step:.01},outerBlur:{type:l.Number,title:`Blur externo`,defaultValue:0,min:0,max:40,step:1},outerSoftness:{type:l.Number,title:`Borda suave`,defaultValue:18,min:0,max:60,step:1},innerGlow:{type:l.Boolean,title:`Glow interno`,defaultValue:!1}})}));export{d as n,u as t};
//# sourceMappingURL=Pulse.C-dByxhl.mjs.map