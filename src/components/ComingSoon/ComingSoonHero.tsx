import { Box, Typography } from "@mui/material";
import hero from "../../assets/photos/home/heroImg.jpg";
import logo from '../../assets/photos/bellaVitaLogo.png'
import RedButton from "../RedButton";
import '../../assets/styles/ComingSoon/ComingSoonHero.css'

export default function ComingSoonHero() {
  return (
    <Box
      sx={{
        height: "100vh",
        backgroundImage: `url(${hero})`,
        backgroundSize: "cover",
        backgroundPosition: "center",
        position: "relative",
        // Keep hero content below the navbar when a short viewport makes them overlap.
        isolation: "isolate",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        textAlign: "center",
        color: "white"
      }}
    >
        <Box
        sx={{
          position: "absolute",
          inset: 0,
          backgroundColor: "rgba(0, 0, 0, 0.3)",
          zIndex: '1'
        }}
      />

      <Box sx={{zIndex: '2'}}>
            <img className="bellaVitaHeroLogoCS" src={logo} alt="bella vita"/>
            <Typography variant="h5" sx={{paddingTop: '3svh'}}> 9914 Old Union Road,<br/>
        Union, KY 41091</Typography>
        <Box mt={4} px={2} display="flex" flexWrap="wrap" gap={3} justifyContent="center">
          <RedButton data={{text: 'Our Menu', link: '/menu'}} />
          <RedButton data={{text: 'Gift Cards', link: '/gift-cards'}} />
          <RedButton data={{text: 'Events', link: '/events'}} />
        </Box>
      </Box>
    </Box>
  );
}
