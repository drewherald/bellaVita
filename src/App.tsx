import { Routes, Route } from "react-router-dom";
import './App.css'
import { createTheme, ThemeProvider } from '@mui/material/styles';
import ScrollToTop from "./components/ScrollToTop";
/*import Home from "./pages/Home";
import Gallery from "./pages/Gallery";*/
import About from "./pages/About";
import ComingSoon from "./pages/ComingSoon";
import Menu from "./pages/Menu";
import NowHiring from "./pages/NowHiring";
import Events from "./pages/Events";
import GiftCards from "./pages/GiftCards";


const THEME = createTheme({
   typography: {
    "fontFamily": `"Alegreya", "Helvetica", "Arial", sans-serif`,
    "fontSize": 14,
    "fontWeightLight": 300,
    "fontWeightRegular": 400,
    "fontWeightMedium": 500
   }
});

function App() {

  return (
    <>
      <div style={{maxWidth: '100svw !important'}}>
      <ThemeProvider theme={THEME}>
      <ScrollToTop />
      <Routes>
        <Route path="/" element={<ComingSoon />} />
       <Route path="/menu" element={<Menu />} />
        <Route path="/about" element={<About />} />
        <Route path="/apply" element={<NowHiring />} />
        <Route path="/events" element={<Events />} />
        <Route path="/gift-cards" element={<GiftCards />} />

      {/*  <Route path="/gallery" element={<Gallery />} />*/}



      </Routes>
      </ThemeProvider>
      </div>
    </>
  )
}

export default App
