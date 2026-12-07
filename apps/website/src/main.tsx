import ReactDOM from "react-dom/client";
import App from "./App";
import Pair from "./Pair";
import "./styles.css";

const path = window.location.pathname;
const Root = path === "/pair" || path.startsWith("/pair/") ? Pair : App;

const container = document.getElementById("root")!;
// The build prerenders the homepage into #root (see prerender.mjs).
if (container.hasChildNodes()) ReactDOM.hydrateRoot(container, <Root />);
else ReactDOM.createRoot(container).render(<Root />);
