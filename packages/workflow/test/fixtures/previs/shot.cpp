// A controlled camera move with an orange subject and a second, protected orange light.
// Write a 24 fps RGB24 animatic, or one material reference with "still".
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <string_view>

constexpr int width = 640, height = 352, last = 72;
constexpr double focal = 510, radius = .64;

struct V {
    double x, y, z;
    V operator+(V b) const { return {x+b.x, y+b.y, z+b.z}; }
    V operator-(V b) const { return {x-b.x, y-b.y, z-b.z}; }
    V operator*(double s) const { return {x*s, y*s, z*s}; }
    double dot(V b) const { return x*b.x + y*b.y + z*b.z; }
    V unit() const { return *this * (1/std::sqrt(dot(*this))); }
};

double clamp(double v) { return std::clamp(v, 0., 1.); }
double ease(double v) { v = clamp(v); return v*v*(3-2*v); }
double glow(double v, double w) { return 1/(1+v*v/(w*w)); }
double seam(double v, double span) { return std::abs(std::remainder(v, span)); }
V mix(V a, V b, double t) { return a*(1-t) + b*t; }
const V ice{.25,.9,1.26}, mist{.58,.77,.92}, amber{1,.38,.045}, rim{.72,1.02,1.22};

struct Shot {
    double t;
    bool lit;
    V eye{0,1.82,-6.6 + t*1.15};
    // Reach centre, briefly float in place, then move to the opposite side.
    V ball{-2.27 + 2.27*ease(t/.39) + 1.96*ease((t-.58)/.42), 1.38 + .36*std::sin(t*3.14159265), 0};
    V shade(V ray) const {
        const V d = eye-ball;
        double b = ray.dot(d), disc = b*b - (d.dot(d) - radius*radius);
        if (disc>0) {
            V n = (d + ray*(-b-std::sqrt(disc)))*(1/radius);
            V ref = ray - n*(2*n.dot(ray));
            const double band = std::abs(n.y + .16*n.x + .17*n.z);
            double lambert = clamp(n.dot(V{-.54,.75,-.37}));
            double fresnel = std::pow(clamp(1+n.dot(ray)),2.2);
            V coat = V{1,.28,.024}*(.67+.46*lambert) + V{0,.19,.07}*lambert;
            if (band<.09) coat = V{.036,.069,.096} + mist*(.24*lambert);
            if (std::abs(band-.09)<.016) coat = V{.98,.83,.62};
            if (!lit) return coat;
            const double edge = std::abs(band-.142);
            if (edge<.009) coat = coat*.53;
            if (band<.015 && n.z<-.35) coat = ice*1.18;
            double strip = glow(ref.y-.82,.065) * clamp((.54-std::abs(ref.x+.25))*14);
            double box = glow(ref.x+.85,.035) * clamp((.58-std::abs(ref.y-.23))*18);
            double key = std::pow(clamp(ref.dot(V{-.42,.76,-.5}.unit())),21);
            return mix(coat,rim,.84*fresnel) + mist*(.87*strip+.65*box+.42*key)
                + V{.85,.34,.12}*(.12*glow(ref.y+.82,.13));
        }

        const double back = (4.6-eye.z)/ray.z;
        const double wall = 5.5/std::max(1e-8,std::abs(ray.x));
        const double plane = (ray.y>0 ? (5.-eye.y) : -eye.y)/ray.y;
        double distance = std::min({back,wall,plane});
        V p = eye + ray*distance;
        double x=std::abs(p.x), y=p.y, z=p.z;
        V color{.042,.078,.121};
        if (distance == back) {
            double panel = std::max(std::abs(x-3.32)-.093,std::abs(y-2.22)-1.52);
            double door = std::max(x-1.93,std::abs(y-1.94)-1.94);
            color = color + mist*(.05 + (lit ? .025*std::sin(x*5)+.045*glow(y-2.4,1) : 0));
            if (door<0) color = V{.076,.125,.18} + mist*(.07*glow(x,.63));
            if (seam(x,.61)<.014 || seam(y,.49)<.012) color=color*.46;
            if (panel<.13 || std::abs(door)<.11) color=color*.38;
            if (panel<0) color=rim;
            double lights = glow(std::max(0.,panel),.18) + glow(door,.043);
            if (std::abs(door)<.025 && y>.06) color=ice*.88;
            if (lit) color=color + ice*(lights*.19+.06*glow(x,2));
            if (p.x>0) {
                // Three amber status lamps must survive the post-production colour change.
                const double box=std::max(std::abs(p.x-4.20)-.68,std::abs(y-3.64)-.25);
                if (box<.09) color = V{.041,.048,.053};
                if (box<0 && seam(p.x-4.2,.46)<.177) color = amber*1.15;
                if (lit) color=color+amber*(.22*glow(std::max(0.,box),.14));
            }
        } else if (distance == wall) {
            color = color + mist*(.07*glow(y-2.4,1));
            if (seam(z,1.5)<.1) color=color*.44;
            if (std::abs(y-.56)<.043 || std::abs(y-3.95)<.05) color=ice;
        } else {
            double lane = std::abs(x-3.32);
            double tile = std::min(seam(z,.98),seam(x,1.42));
            color = color + mist*(.061+.12*glow(x,1.95)+.045*glow(z-4,1));
            if (tile<.018) color=color*.54;
            if (lane<.07 || (x>1.89 && x<1.95 && seam(z,1.4)>.17)) color=ice*.9;
            if (lit) {
                color=color+ice*(.24*glow(lane,.18)+.08*glow(x-1.92,.14)+.05*glow(x,2.0));
                color=color+V{.04,.06,.08}*(.45*std::sin(p.x*32+std::sin(z*437))+.28*std::cos(z*192));
            }
            if (ray.y<0) {
                color=color*(1-.76*glow(p.x-ball.x,.85)*glow(z,1.1));
                if (lit) color=color+amber*(.37*glow(p.x-ball.x,.62)*glow(z,1.8));
            }
        }
        return color;
    }

    void render(int frame) const {
        unsigned char row[width*3];
        for (int j=0; j<height; j++) {
            for (int i=0; i<width; i++) {
                double u=i+.5-width*.5, v=height*.5-j-.5;
                auto color=shade(V{u,v,focal}.unit());
                if (lit) color=color*(1.05-.2*(u*u+v*v)/130000.);
                int k=i*3;
                for (double c : {color.x,color.y,color.z}) row[k++]=static_cast<unsigned char>(255*clamp(c)+.5);
            }
            if (std::fwrite(row,1,sizeof(row),stdout) != sizeof(row)) std::exit(1);
        }
        double scale=focal / (-eye.z);
        std::fprintf(stderr,"%d,%.4f,%.4f,%.4f,%.4f,%.4f\n",frame,width*.5+ball.x*scale,
            height*.5+(eye.y-ball.y)*scale,radius*scale, width*.5+4.2*focal/(4.6-eye.z),3.32*focal/(4.6-eye.z));
    }
};

int main(int argc, char** argv) {
    const std::string_view mode=argc==2 ? argv[1] : "draft";
    if (mode!="draft" && mode!="still" && mode!="render") return 2;
    for (int i=0; i<=(mode=="still" ? 0 : last); i++)
        Shot{double(i)/last,mode!="draft"}.render(i);
}
